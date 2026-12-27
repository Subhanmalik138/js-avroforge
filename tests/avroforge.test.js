import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseSchema, canonicalForm, SchemaError,
} from '../src/schema.js';
import {
  encode, decode, decodeExact, toLogical,
  decimalFromString, decimalToString, CodecError,
} from '../src/codec.js';
import { decodeResolved, resolvable, ResolutionError } from '../src/resolve.js';
import { readContainer, writeContainer, checkContainer } from '../src/ocf.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'src', 'cli.js');

const roundTrip = (value, schemaJson) => {
  const schema = parseSchema(schemaJson);
  return decodeExact(encode(value, schema), schema);
};

// ------------------------------------------------------------ schema

test('parses primitives, records and nested named types with namespaces', () => {
  const schema = parseSchema({
    type: 'record', name: 'Order', namespace: 'shop',
    fields: [
      { name: 'status', type: { type: 'enum', name: 'Status', symbols: ['A', 'B'] } },
      { name: 'again', type: 'Status' },
      { name: 'other', type: 'shop.Status' },
    ],
  });
  assert.equal(schema.fullname, 'shop.Order');
  assert.equal(schema.fields[1].type.kind, 'ref');
  assert.equal(schema.fields[1].type.name, 'shop.Status');
});

test('recursive records reference themselves', () => {
  const schema = parseSchema({
    type: 'record', name: 'Node',
    fields: [
      { name: 'value', type: 'long' },
      { name: 'next', type: ['null', 'Node'], default: null },
    ],
  });
  const value = { value: 1n, next: { value: 2n, next: null } };
  assert.deepEqual(decodeExact(encode(value, schema), schema), value);
});

test('rejects duplicate named types and undefined references', () => {
  assert.throws(() => parseSchema({
    type: 'record', name: 'R',
    fields: [
      { name: 'a', type: { type: 'enum', name: 'E', symbols: ['X'] } },
      { name: 'b', type: { type: 'enum', name: 'E', symbols: ['Y'] } },
    ],
  }), SchemaError);
  assert.throws(() => parseSchema({
    type: 'record', name: 'R',
    fields: [{ name: 'a', type: 'Missing' }],
  }), /undefined type name/);
});

test('rejects invalid unions, names and enum defaults', () => {
  assert.throws(() => parseSchema(['int', 'int']), /duplicate type/);
  assert.throws(() => parseSchema([['int'], 'string']), SchemaError);
  assert.throws(() => parseSchema({
    type: 'record', name: '9Bad', fields: [],
  }), /not a valid Avro name/);
  assert.throws(() => parseSchema({
    type: 'enum', name: 'E', symbols: ['A'], default: 'B',
  }), /not one of its symbols/);
});

test('validates field defaults against the first union branch', () => {
  assert.throws(() => parseSchema({
    type: 'record', name: 'R',
    fields: [{ name: 'a', type: ['null', 'string'], default: 'x' }],
  }), /invalid default/);
  assert.throws(() => parseSchema({
    type: 'record', name: 'R',
    fields: [{ name: 'a', type: 'int', default: 2 ** 31 }],
  }), /invalid default/);
});

test('validates logical type annotations', () => {
  assert.throws(() => parseSchema({ type: 'string', logicalType: 'date' }),
    /cannot annotate/);
  assert.throws(() => parseSchema(
    { type: 'bytes', logicalType: 'decimal', precision: 4, scale: 9 }),
    /scale/);
  const ok = parseSchema({ type: 'int', logicalType: 'date' });
  assert.equal(ok.logicalType, 'date');
});

test('parsing canonical form strips docs/defaults and expands names', () => {
  const schema = parseSchema({
    type: 'record', name: 'R', namespace: 'ex', doc: 'hello',
    fields: [
      { name: 'a', type: 'long', default: 5, doc: 'x' },
      { name: 'b', type: { type: 'array', items: 'string' } },
    ],
  });
  assert.equal(canonicalForm(schema),
    '{"name":"ex.R","type":"record","fields":[' +
    '{"name":"a","type":"long"},' +
    '{"name":"b","type":{"type":"array","items":"string"}}]}');
});

// ------------------------------------------------------------ codec

test('round-trips every primitive', () => {
  assert.equal(roundTrip(null, 'null'), null);
  assert.equal(roundTrip(true, 'boolean'), true);
  assert.equal(roundTrip(-123456, 'int'), -123456);
  assert.equal(roundTrip(2 ** 31 - 1, 'int'), 2 ** 31 - 1);
  assert.equal(roundTrip(-(2n ** 63n), 'long'), -(2n ** 63n));
  assert.equal(roundTrip(2n ** 63n - 1n, 'long'), 2n ** 63n - 1n);
  assert.equal(roundTrip(1.5, 'float'), 1.5);
  assert.equal(roundTrip(Math.PI, 'double'), Math.PI);
  assert.equal(roundTrip('héllo ✓', 'string'), 'héllo ✓');
  assert.deepEqual(roundTrip(Buffer.from([0, 1, 255]), 'bytes'),
    Buffer.from([0, 1, 255]));
});

test('zig-zag varint matches the specification examples', () => {
  // From the Avro spec: 0->00, -1->01, 1->02, -2->03, 2->04,
  // -64->7f, 64->80 01.
  const cases = [
    [0n, [0x00]], [-1n, [0x01]], [1n, [0x02]], [-2n, [0x03]],
    [2n, [0x04]], [-64n, [0x7f]], [64n, [0x80, 0x01]],
  ];
  const schema = parseSchema('long');
  for (const [value, bytes] of cases) {
    assert.deepEqual([...encode(value, schema)], bytes);
    assert.equal(decodeExact(Buffer.from(bytes), schema), value);
  }
});

test('round-trips enum, fixed, array, map and nested records', () => {
  const schemaJson = {
    type: 'record', name: 'Doc',
    fields: [
      { name: 'kind', type: { type: 'enum', name: 'Kind', symbols: ['A', 'B'] } },
      { name: 'hash', type: { type: 'fixed', name: 'Hash', size: 4 } },
      { name: 'scores', type: { type: 'array', items: 'double' } },
      { name: 'meta', type: { type: 'map', values: 'long' } },
    ],
  };
  const value = {
    kind: 'B', hash: Buffer.from([1, 2, 3, 4]),
    scores: [0.5, 2.5], meta: { x: 10n, y: -3n },
  };
  assert.deepEqual(roundTrip(value, schemaJson), value);
});

test('missing fields fall back to defaults, including bytes defaults', () => {
  const schema = parseSchema({
    type: 'record', name: 'R',
    fields: [
      { name: 'a', type: 'int', default: 7 },
      { name: 'b', type: 'bytes', default: '\u0001\u00ff' },
      { name: 'c', type: ['null', 'string'], default: null },
    ],
  });
  assert.deepEqual(decodeExact(encode({}, schema), schema),
    { a: 7, b: Buffer.from([1, 255]), c: null });
  assert.throws(() => encode({}, parseSchema({
    type: 'record', name: 'S', fields: [{ name: 'x', type: 'int' }],
  })), /missing field/);
});

test('union encode picks first matching branch and honours forced branch', () => {
  const schema = parseSchema(['null', 'string']);
  assert.deepEqual([...encode(null, schema)], [0]);
  assert.deepEqual([...encode('hi', schema)], [2, 4, 0x68, 0x69]);
  assert.equal(decodeExact(encode({ string: 'hi' }, schema), schema), 'hi');
  assert.throws(() => encode(42, schema), /matches no branch/);
});

test('decoder rejects truncated, trailing and out-of-range input', () => {
  assert.throws(() => decodeExact(Buffer.from([0x80]), parseSchema('long')),
    CodecError);
  assert.throws(() => decodeExact(Buffer.from([0, 0]), parseSchema('long')),
    /trailing/);
  assert.throws(() => decodeExact(Buffer.from([2]), parseSchema('boolean')),
    /invalid boolean/);
  assert.throws(
    () => decodeExact(Buffer.from([10, 0xff]), parseSchema('string')),
    CodecError);
  const enumSchema = parseSchema(
    { type: 'enum', name: 'E', symbols: ['A'] });
  assert.throws(() => decodeExact(Buffer.from([4]), enumSchema), /out of range/);
});

test('decoder accepts negative array block counts with block sizes', () => {
  // Hand-built: count -2 (zigzag 03), block size 2 (04), items 1 (02),
  // 2 (04), terminator 0.
  const schema = parseSchema({ type: 'array', items: 'int' });
  const buf = Buffer.from([0x03, 0x04, 0x02, 0x04, 0x00]);
  assert.deepEqual(decodeExact(buf, schema), [1, 2]);
  const lying = Buffer.from([0x03, 0x08, 0x02, 0x04, 0x00]);
  assert.throws(() => decodeExact(lying, schema), /block declares/);
});

test('decimal logical type converts both ways, including negatives', () => {
  for (const [text, scale] of [
    ['0.00', 2], ['249.99', 2], ['-1234.50', 2], ['1000000', 0],
    ['-0.01', 2], ['999999999999.99', 2],
  ]) {
    assert.equal(decimalToString(decimalFromString(text, scale), scale), text);
  }
  assert.throws(() => decimalFromString('1.234', 2), /fractional digits/);
});

test('toLogical renders dates, timestamps and decimals', () => {
  const schema = parseSchema({
    type: 'record', name: 'R',
    fields: [
      { name: 'd', type: { type: 'int', logicalType: 'date' } },
      { name: 'ts', type: { type: 'long', logicalType: 'timestamp-millis' } },
      {
        name: 'amt',
        type: { type: 'bytes', logicalType: 'decimal', precision: 9, scale: 2 },
      },
    ],
  });
  const out = toLogical({
    d: Math.floor(Date.UTC(2026, 0, 2) / 86_400_000),
    ts: BigInt(Date.UTC(2026, 0, 2, 3, 4, 5)),
    amt: decimalFromString('12.30', 2),
  }, schema);
  assert.deepEqual(out, {
    d: '2026-01-02', ts: '2026-01-02T03:04:05.000Z', amt: '12.30',
  });
});

// ------------------------------------------------------- resolution

const writerV1 = {
  type: 'record', name: 'User', namespace: 'app',
  fields: [
    { name: 'id', type: 'int' },
    { name: 'name', type: 'string' },
    { name: 'legacy', type: 'string' },
  ],
};

test('resolution adds defaulted fields, drops fields, promotes types', () => {
  const writer = parseSchema(writerV1);
  const reader = parseSchema({
    type: 'record', name: 'User', namespace: 'app',
    fields: [
      { name: 'id', type: 'long' },
      { name: 'name', type: 'string' },
      { name: 'email', type: ['null', 'string'], default: null },
    ],
  });
  const buf = encode({ id: 5, name: 'Subhan', legacy: 'x' }, writer);
  assert.deepEqual(decodeResolved(buf, writer, reader).value,
    { id: 5n, name: 'Subhan', email: null });
});

test('resolution renames fields and records through aliases', () => {
  const writer = parseSchema(writerV1);
  const reader = parseSchema({
    type: 'record', name: 'Account', namespace: 'app',
    aliases: ['app.User'],
    fields: [
      { name: 'user_id', type: 'int', aliases: ['id'] },
      { name: 'name', type: 'string' },
      { name: 'legacy', type: 'string' },
    ],
  });
  const buf = encode({ id: 9, name: 'A', legacy: 'y' }, writer);
  assert.equal(decodeResolved(buf, writer, reader).value.user_id, 9);
});

test('resolution fails loudly when a reader field has no default', () => {
  const writer = parseSchema(writerV1);
  const reader = parseSchema({
    type: 'record', name: 'User', namespace: 'app',
    fields: [
      { name: 'id', type: 'int' },
      { name: 'name', type: 'string' },
      { name: 'legacy', type: 'string' },
      { name: 'required_new', type: 'string' },
    ],
  });
  const buf = encode({ id: 1, name: 'A', legacy: 'y' }, writer);
  assert.throws(() => decodeResolved(buf, writer, reader), ResolutionError);
});

test('resolution handles enum symbol removal via reader default', () => {
  const writer = parseSchema(
    { type: 'enum', name: 'S', symbols: ['A', 'B', 'C'] });
  const reader = parseSchema(
    { type: 'enum', name: 'S', symbols: ['A', 'B'], default: 'A' });
  assert.equal(decodeResolved(encode('C', writer), writer, reader).value, 'A');
  const strict = parseSchema({ type: 'enum', name: 'S', symbols: ['A', 'B'] });
  assert.throws(
    () => decodeResolved(encode('C', writer), writer, strict),
    ResolutionError);
});

test('resolution promotes inside arrays, maps and unions', () => {
  const writer = parseSchema({
    type: 'record', name: 'R',
    fields: [
      { name: 'xs', type: { type: 'array', items: 'int' } },
      { name: 'maybe', type: ['null', 'int'], default: null },
    ],
  });
  const reader = parseSchema({
    type: 'record', name: 'R',
    fields: [
      { name: 'xs', type: { type: 'array', items: 'double' } },
      { name: 'maybe', type: ['null', 'long'], default: null },
    ],
  });
  const buf = encode({ xs: [1, 2], maybe: 3 }, writer);
  assert.deepEqual(decodeResolved(buf, writer, reader).value,
    { xs: [1, 2], maybe: 3n });
  assert.equal(resolvable(parseSchema('int'), parseSchema('double')), true);
  assert.equal(resolvable(parseSchema('string'), parseSchema('int')), false);
});

// ------------------------------------------------------------- OCF

const orderSchemaJson = JSON.stringify({
  type: 'record', name: 'Order', namespace: 'shop',
  fields: [
    { name: 'id', type: 'long' },
    { name: 'item', type: 'string' },
  ],
});

test('container round-trips with null and deflate codecs, multi-block', () => {
  const schema = parseSchema(orderSchemaJson);
  for (const codec of ['null', 'deflate']) {
    const buf = writeContainer({
      schema, schemaJson: orderSchemaJson, codec,
      blocks: [
        [{ id: 1n, item: 'a' }, { id: 2n, item: 'b' }],
        [{ id: 3n, item: 'c' }],
      ],
      metadata: { source: 'test' },
    });
    const read = readContainer(buf);
    assert.equal(read.codec, codec);
    assert.equal(read.blocks.length, 2);
    assert.deepEqual(read.records.map((r) => r.id), [1n, 2n, 3n]);
    assert.equal(read.metadata.source.toString(), 'test');
    assert.equal(checkContainer(buf).ok, true);
  }
});

test('check reports sync corruption and truncation instead of throwing', () => {
  const schema = parseSchema(orderSchemaJson);
  const buf = writeContainer({
    schema, schemaJson: orderSchemaJson,
    blocks: [[{ id: 1n, item: 'a' }]],
  });
  const corrupted = Buffer.from(buf);
  corrupted[corrupted.length - 1] ^= 0xff; // break the trailing sync
  const report = checkContainer(corrupted);
  assert.equal(report.ok, false);
  assert.match(report.issues[0].message, /sync marker mismatch/);

  const truncated = buf.subarray(0, buf.length - 20);
  assert.equal(checkContainer(truncated).ok, false);
  assert.equal(checkContainer(Buffer.from('not avro')).ok, false);
});

test('container read applies a reader schema (schema evolution)', () => {
  const schema = parseSchema(orderSchemaJson);
  const buf = writeContainer({
    schema, schemaJson: orderSchemaJson,
    blocks: [[{ id: 1n, item: 'a' }]],
  });
  const reader = parseSchema({
    type: 'record', name: 'Order', namespace: 'shop',
    fields: [
      { name: 'id', type: 'long' },
      { name: 'item', type: 'string' },
      { name: 'priority', type: 'int', default: 1 },
    ],
  });
  const read = readContainer(buf, { readerSchema: reader });
  assert.deepEqual(read.records, [{ id: 1n, item: 'a', priority: 1 }]);
});

// ------------------------------------------------------------- CLI

test('CLI demo, encode, dump, check and validate work end to end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avroforge-'));
  const demoFile = join(dir, 'demo.avro');
  execFileSync('node', [cli, 'demo', demoFile]);
  const info = execFileSync('node', [cli, 'info', demoFile], { encoding: 'utf8' });
  assert.match(info, /record shop\.events\.Order/);
  const dump = execFileSync(
    'node', [cli, 'dump', '--logical', demoFile], { encoding: 'utf8' });
  const first = JSON.parse(dump.trim().split('\n')[0]);
  assert.equal(first.customer, 'Ayesha');
  assert.equal(first.total, '249.99');

  const schemaFile = join(dir, 's.avsc');
  const inFile = join(dir, 'in.jsonl');
  const outFile = join(dir, 'out.avro');
  writeFileSync(schemaFile, orderSchemaJson);
  writeFileSync(inFile, '{"id":1,"item":"a"}\n{"id":2,"item":"b"}\n');
  execFileSync('node', [cli, 'encode', '--schema', schemaFile,
    '--in', inFile, '--out', outFile, '--codec', 'deflate']);
  const roundTripped = execFileSync(
    'node', [cli, 'dump', outFile], { encoding: 'utf8' });
  assert.deepEqual(roundTripped.trim().split('\n').map(JSON.parse),
    [{ id: 1, item: 'a' }, { id: 2, item: 'b' }]);

  const okCheck = spawnSync('node', [cli, 'check', outFile]);
  assert.equal(okCheck.status, 0);
  const bytes = readFileSync(outFile);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(outFile, bytes);
  const badCheck = spawnSync('node', [cli, 'check', outFile]);
  assert.equal(badCheck.status, 1);

  const validated = execFileSync(
    'node', [cli, 'validate', schemaFile], { encoding: 'utf8' });
  assert.match(validated, /valid schema: shop\.Order/);
});
