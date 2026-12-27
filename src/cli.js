#!/usr/bin/env node
// avroforge — inspect, audit, convert and evolve Apache Avro data.
//
//   avroforge info     <file.avro|-> [--json]
//   avroforge schema   <file.avro|-> [--canonical]
//   avroforge dump     <file.avro|-> [--logical] [--reader reader.avsc]
//   avroforge check    <file.avro|-> [--json]     exit 1 on any issue
//   avroforge validate <schema.avsc|->
//   avroforge encode   --schema s.avsc --in records.jsonl --out file.avro
//                      [--codec null|deflate] [--block-size N]
//   avroforge demo     [file.avro]   write (or describe) a sample file
//
// Records print as JSON lines. Buffers print as {"$bytes":"<base64>"} and
// encode accepts the same form, so dump | encode round-trips. Longs print
// as numbers when they fit in a safe integer, else as strings.

import { readFileSync, writeFileSync } from 'node:fs';
import { parseSchema, canonicalForm, typeLabel, deref } from './schema.js';
import { encode, toLogical, decimalFromString } from './codec.js';
import { readContainer, writeContainer, checkContainer } from './ocf.js';

const USAGE = `usage:
  avroforge info     <file.avro|-> [--json]
  avroforge schema   <file.avro|-> [--canonical]
  avroforge dump     <file.avro|-> [--logical] [--reader reader.avsc]
  avroforge check    <file.avro|-> [--json]
  avroforge validate <schema.avsc|->
  avroforge encode   --schema s.avsc --in records.jsonl --out file.avro [--codec null|deflate] [--block-size N]
  avroforge demo     [file.avro]`;

function readInput(path) {
  return path === '-' || path === undefined
    ? readFileSync(0)
    : readFileSync(path);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (['json', 'logical', 'canonical'].includes(name)) flags[name] = true;
      else flags[name] = argv[++i];
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

// JSON-safe rendering of a decoded value.
export function toJsonValue(value) {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (Buffer.isBuffer(value)) return { $bytes: value.toString('base64') };
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, toJsonValue(v)]));
  }
  return value;
}

// Inverse of toJsonValue, guided by the schema so strings that mean
// longs, decimals or bytes become the right JS values before encoding.
export function fromJsonValue(value, schema) {
  const node = deref(schema);
  if (value === null || value === undefined) return value;
  switch (node.kind) {
    case 'long':
      return BigInt(value);
    case 'bytes':
    case 'fixed': {
      if (node.logicalType === 'decimal' &&
          (typeof value === 'string' || typeof value === 'number')) {
        const buf = decimalFromString(value, node.scale ?? 0);
        if (node.kind === 'fixed') {
          if (buf.length > node.size) {
            throw new Error(`decimal ${value} does not fit fixed(${node.size})`);
          }
          const padded = Buffer.alloc(node.size, buf[0] & 0x80 ? 0xff : 0x00);
          buf.copy(padded, node.size - buf.length);
          return padded;
        }
        return buf;
      }
      if (typeof value === 'object' && typeof value.$bytes === 'string') {
        return Buffer.from(value.$bytes, 'base64');
      }
      throw new Error('bytes/fixed values must be {"$bytes":"<base64>"} ' +
        '(or a decimal string for decimal logical types)');
    }
    case 'array':
      return value.map((v) => fromJsonValue(v, node.items));
    case 'map':
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, fromJsonValue(v, node.values)]));
    case 'record': {
      const out = {};
      for (const field of node.fields) {
        if (Object.prototype.hasOwnProperty.call(value, field.name)) {
          out[field.name] = fromJsonValue(value[field.name], field.type);
        }
      }
      return out;
    }
    case 'union': {
      // {"branchName": value} forces a branch; otherwise convert against
      // the first branch whose shape plausibly fits and let encode()
      // make the final call.
      if (typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length === 1) {
          const branch = node.branches.find((b) =>
            (deref(b).fullname ?? deref(b).kind) === keys[0]);
          if (branch) return { [keys[0]]: fromJsonValue(value[keys[0]], branch) };
        }
      }
      for (const branch of node.branches) {
        try {
          const converted = fromJsonValue(value, branch);
          encode(converted, branch); // trial: throws if it does not fit
          return converted;
        } catch {
          // try the next branch
        }
      }
      return value;
    }
    default:
      return value;
  }
}

function summariseSchema(schema, indent = '') {
  const node = deref(schema);
  if (node.kind === 'record') {
    const lines = [`${indent}record ${node.fullname}`];
    for (const field of node.fields) {
      const def = field.hasDefault
        ? ` = ${JSON.stringify(field.default)}`
        : '';
      lines.push(`${indent}  ${field.name}: ${typeLabel(field.type)}${def}`);
    }
    return lines;
  }
  return [`${indent}${typeLabel(schema)}`];
}

function cmdInfo(buf, flags) {
  const container = readContainer(buf);
  const recordCount = container.records.length;
  if (flags.json) {
    console.log(JSON.stringify({
      codec: container.codec,
      schema: JSON.parse(container.schemaJson),
      headerBytes: container.headerBytes,
      blocks: container.blocks,
      records: recordCount,
      metadata: Object.fromEntries(Object.entries(container.metadata)
        .filter(([k]) => !k.startsWith('avro.'))
        .map(([k, v]) => [k, v.toString('utf8')])),
    }, null, 2));
    return 0;
  }
  console.log(`codec:   ${container.codec}`);
  console.log(`header:  ${container.headerBytes} bytes`);
  console.log(`blocks:  ${container.blocks.length}`);
  container.blocks.forEach((block, i) => {
    const ratio = block.uncompressedSize > 0
      ? ` (${(100 * block.size / block.uncompressedSize).toFixed(1)}% of raw)`
      : '';
    console.log(`  #${i} offset ${block.offset}: ${block.count} record(s), ` +
      `${block.size} byte(s)${ratio}, sync ok`);
  });
  console.log(`records: ${recordCount}`);
  console.log('schema:');
  for (const line of summariseSchema(container.schema, '  ')) console.log(line);
  const extra = Object.keys(container.metadata)
    .filter((k) => !k.startsWith('avro.'));
  if (extra.length > 0) console.log(`metadata: ${extra.join(', ')}`);
  return 0;
}

function cmdSchema(buf, flags) {
  const container = readContainer(buf);
  if (flags.canonical) {
    console.log(canonicalForm(container.schema));
  } else {
    console.log(JSON.stringify(JSON.parse(container.schemaJson), null, 2));
  }
  return 0;
}

function cmdDump(buf, flags) {
  const readerSchema = flags.reader
    ? parseSchema(readFileSync(flags.reader, 'utf8'))
    : null;
  const container = readContainer(buf, { readerSchema });
  const schema = readerSchema ?? container.schema;
  for (const record of container.records) {
    const value = flags.logical ? toLogical(record, schema) : record;
    console.log(JSON.stringify(toJsonValue(value)));
  }
  return 0;
}

function cmdCheck(buf, flags) {
  const report = checkContainer(buf);
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(`OK: ${report.recordCount} record(s) in ` +
      `${report.blockCount} block(s), codec ${report.codec}, ` +
      'all sync markers and records valid');
  } else {
    for (const issue of report.issues) {
      console.log(`offset ${issue.offset}: ${issue.message}`);
    }
    console.log(`FAILED: ${report.issues.length} issue(s)`);
  }
  return report.ok ? 0 : 1;
}

function cmdValidate(buf) {
  const schema = parseSchema(buf.toString('utf8'));
  console.log(`valid schema: ${typeLabel(schema)}`);
  for (const line of summariseSchema(schema)) console.log(line);
  console.log(`canonical: ${canonicalForm(schema)}`);
  return 0;
}

function cmdEncode(flags) {
  if (!flags.schema || !flags.in || !flags.out) {
    console.error('encode requires --schema, --in and --out\n' + USAGE);
    return 2;
  }
  const schemaJson = readFileSync(flags.schema, 'utf8').trim();
  const schema = parseSchema(schemaJson);
  const lines = readInput(flags.in).toString('utf8')
    .split('\n').map((l) => l.trim()).filter(Boolean);
  const records = lines.map((line, i) => {
    try {
      return fromJsonValue(JSON.parse(line), schema);
    } catch (err) {
      throw new Error(`input line ${i + 1}: ${err.message}`);
    }
  });
  const blockSize = Number(flags['block-size'] ?? 1000);
  if (!Number.isInteger(blockSize) || blockSize <= 0) {
    console.error('--block-size must be a positive integer');
    return 2;
  }
  const blocks = [];
  for (let i = 0; i < records.length; i += blockSize) {
    blocks.push(records.slice(i, i + blockSize));
  }
  const buf = writeContainer({
    schema,
    schemaJson,
    codec: flags.codec ?? 'null',
    blocks,
  });
  if (flags.out === '-') process.stdout.write(buf);
  else writeFileSync(flags.out, buf);
  console.error(`wrote ${records.length} record(s) in ${blocks.length} ` +
    `block(s), ${buf.length} bytes, codec ${flags.codec ?? 'null'}`);
  return 0;
}

const DEMO_SCHEMA = {
  type: 'record',
  name: 'Order',
  namespace: 'shop.events',
  fields: [
    { name: 'id', type: 'long' },
    { name: 'customer', type: 'string' },
    {
      name: 'status',
      type: {
        type: 'enum',
        name: 'Status',
        symbols: ['PLACED', 'PAID', 'SHIPPED', 'CANCELLED'],
        default: 'PLACED',
      },
    },
    {
      name: 'total',
      type: { type: 'bytes', logicalType: 'decimal', precision: 10, scale: 2 },
    },
    {
      name: 'placed_on',
      type: { type: 'int', logicalType: 'date' },
    },
    { name: 'tags', type: { type: 'array', items: 'string' }, default: [] },
    { name: 'note', type: ['null', 'string'], default: null },
  ],
};

function cmdDemo(positional) {
  const schemaJson = JSON.stringify(DEMO_SCHEMA);
  const schema = parseSchema(schemaJson);
  const records = [
    {
      id: 1001n, customer: 'Ayesha', status: 'PAID',
      total: decimalFromString('249.99', 2),
      placed_on: Math.floor(Date.UTC(2026, 11, 20) / 86_400_000),
      tags: ['priority'], note: 'gift wrap',
    },
    {
      id: 1002n, customer: 'Bilal', status: 'PLACED',
      total: decimalFromString('59.50', 2),
      placed_on: Math.floor(Date.UTC(2026, 11, 21) / 86_400_000),
      tags: [], note: null,
    },
  ];
  const buf = writeContainer({
    schema, schemaJson, codec: 'deflate', blocks: [records],
  });
  if (positional[0]) {
    writeFileSync(positional[0], buf);
    console.log(`wrote ${positional[0]} (${buf.length} bytes, deflate, ` +
      `${records.length} records)`);
    console.log(`try: avroforge info ${positional[0]} && ` +
      `avroforge dump --logical ${positional[0]}`);
    return 0;
  }
  console.log(`sample container: ${buf.length} bytes, deflate codec`);
  cmdInfo(buf, {});
  console.log('records (--logical):');
  cmdDump(buf, { logical: true });
  const report = checkContainer(buf);
  console.log(`check: ${report.ok ? 'OK' : 'FAILED'}`);
  return 0;
}

function main(argv) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  try {
    switch (command) {
      case 'info':
        return cmdInfo(readInput(positional[0]), flags);
      case 'schema':
        return cmdSchema(readInput(positional[0]), flags);
      case 'dump':
        return cmdDump(readInput(positional[0]), flags);
      case 'check':
        return cmdCheck(readInput(positional[0]), flags);
      case 'validate':
        return cmdValidate(readInput(positional[0]));
      case 'encode':
        return cmdEncode(flags);
      case 'demo':
        return cmdDemo(positional);
      default:
        console.error(USAGE);
        return 2;
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
