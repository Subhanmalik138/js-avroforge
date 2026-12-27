// Avro binary encoding and decoding, straight from the specification.
//
// Value representation in JavaScript:
//   null -> null          boolean -> boolean
//   int -> number         long -> BigInt (encode also accepts number)
//   float/double -> number
//   bytes/fixed -> Buffer string/enum -> string
//   array -> Array        map/record -> plain object
//   union -> the branch value itself; on encode the first branch the
//            value matches wins, or force one with { branchName: value }
//
// The decoder is strict: truncated input, overlong varints, out-of-range
// enum/union indexes, invalid UTF-8 and block sizes that disagree with
// the bytes actually consumed are all errors with a byte offset.

import { deref } from './schema.js';

export class CodecError extends Error {
  constructor(message, offset) {
    super(offset === undefined ? message : `${message} (at byte offset ${offset})`);
    this.name = 'CodecError';
    this.offset = offset;
  }
}

const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------- encode

class Writer {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(buf) {
    this.chunks.push(buf);
    this.length += buf.length;
  }

  byte(b) {
    this.push(Buffer.from([b]));
  }

  // Zig-zag varint: the encoding behind int and long.
  varint(value) {
    let zz = (value << 1n) ^ (value >> 63n);
    const bytes = [];
    do {
      let b = Number(zz & 0x7fn);
      zz >>= 7n;
      if (zz !== 0n) b |= 0x80;
      bytes.push(b);
    } while (zz !== 0n);
    this.push(Buffer.from(bytes));
  }

  finish() {
    return Buffer.concat(this.chunks, this.length);
  }
}

function toLong(value, what) {
  let v;
  if (typeof value === 'bigint') v = value;
  else if (typeof value === 'number' && Number.isInteger(value)) v = BigInt(value);
  else throw new CodecError(`${what} must be an integer, got ${describe(value)}`);
  if (v < LONG_MIN || v > LONG_MAX) {
    throw new CodecError(`${what} ${v} is outside the 64-bit long range`);
  }
  return v;
}

function describe(value) {
  if (value === null) return 'null';
  if (Buffer.isBuffer(value)) return `Buffer(${value.length})`;
  if (Array.isArray(value)) return `array(${value.length})`;
  return `${typeof value} ${JSON.stringify(value)?.slice(0, 60)}`;
}

// Does this JS value fit this schema? Drives union branch selection.
export function matches(value, schema) {
  const node = deref(schema);
  switch (node.kind) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'int':
      return Number.isInteger(value) && value >= (-(2 ** 31)) && value <= 2 ** 31 - 1;
    case 'long':
      return (typeof value === 'bigint' && value >= LONG_MIN && value <= LONG_MAX) ||
        (typeof value === 'number' && Number.isInteger(value) &&
          Number.isSafeInteger(value));
    case 'float':
    case 'double':
      return typeof value === 'number';
    case 'string':
      return typeof value === 'string';
    case 'bytes':
      return Buffer.isBuffer(value) || value instanceof Uint8Array;
    case 'fixed':
      return (Buffer.isBuffer(value) || value instanceof Uint8Array) &&
        value.length === node.size;
    case 'enum':
      return typeof value === 'string' && node.symbols.includes(value);
    case 'array':
      return Array.isArray(value) && value.every((v) => matches(v, node.items));
    case 'map':
      return isPlainObject(value) &&
        Object.values(value).every((v) => matches(v, node.values));
    case 'record':
      return isPlainObject(value) && node.fields.every((f) =>
        Object.prototype.hasOwnProperty.call(value, f.name)
          ? matches(value[f.name], f.type)
          : f.hasDefault);
    case 'union':
      return node.branches.some((b) => matches(value, b));
    default:
      return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    !Array.isArray(value) && !Buffer.isBuffer(value) &&
    !(value instanceof Uint8Array);
}

function branchName(branch) {
  const node = deref(branch);
  return node.fullname ?? node.kind;
}

function writeValue(writer, value, schema, path) {
  const node = deref(schema);
  switch (node.kind) {
    case 'null':
      if (value !== null) throw new CodecError(`${path}: expected null, got ${describe(value)}`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new CodecError(`${path}: expected boolean, got ${describe(value)}`);
      }
      writer.byte(value ? 1 : 0);
      return;
    case 'int': {
      if (!Number.isInteger(value) || value < (-(2 ** 31)) || value > 2 ** 31 - 1) {
        throw new CodecError(`${path}: expected 32-bit int, got ${describe(value)}`);
      }
      writer.varint(BigInt(value));
      return;
    }
    case 'long':
      writer.varint(toLong(value, path));
      return;
    case 'float': {
      if (typeof value !== 'number') {
        throw new CodecError(`${path}: expected float, got ${describe(value)}`);
      }
      const buf = Buffer.alloc(4);
      buf.writeFloatLE(value, 0);
      writer.push(buf);
      return;
    }
    case 'double': {
      if (typeof value !== 'number') {
        throw new CodecError(`${path}: expected double, got ${describe(value)}`);
      }
      const buf = Buffer.alloc(8);
      buf.writeDoubleLE(value, 0);
      writer.push(buf);
      return;
    }
    case 'bytes': {
      const buf = asBuffer(value, path);
      writer.varint(BigInt(buf.length));
      writer.push(buf);
      return;
    }
    case 'string': {
      if (typeof value !== 'string') {
        throw new CodecError(`${path}: expected string, got ${describe(value)}`);
      }
      const buf = Buffer.from(value, 'utf8');
      writer.varint(BigInt(buf.length));
      writer.push(buf);
      return;
    }
    case 'fixed': {
      const buf = asBuffer(value, path);
      if (buf.length !== node.size) {
        throw new CodecError(
          `${path}: fixed ${node.fullname} needs ${node.size} bytes, got ${buf.length}`);
      }
      writer.push(buf);
      return;
    }
    case 'enum': {
      const index = node.symbols.indexOf(value);
      if (index < 0) {
        throw new CodecError(
          `${path}: ${JSON.stringify(value)} is not a symbol of enum ${node.fullname} ` +
          `(${node.symbols.join(', ')})`);
      }
      writer.varint(BigInt(index));
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        throw new CodecError(`${path}: expected array, got ${describe(value)}`);
      }
      if (value.length > 0) {
        writer.varint(BigInt(value.length));
        value.forEach((item, i) => writeValue(writer, item, node.items, `${path}[${i}]`));
      }
      writer.varint(0n);
      return;
    }
    case 'map': {
      if (!isPlainObject(value)) {
        throw new CodecError(`${path}: expected map object, got ${describe(value)}`);
      }
      const entries = Object.entries(value);
      if (entries.length > 0) {
        writer.varint(BigInt(entries.length));
        for (const [key, v] of entries) {
          writeValue(writer, key, { kind: 'string' }, `${path} key`);
          writeValue(writer, v, node.values, `${path}.${key}`);
        }
      }
      writer.varint(0n);
      return;
    }
    case 'record': {
      if (!isPlainObject(value)) {
        throw new CodecError(`${path}: expected record ${node.fullname} object, ` +
          `got ${describe(value)}`);
      }
      for (const field of node.fields) {
        if (Object.prototype.hasOwnProperty.call(value, field.name)) {
          writeValue(writer, value[field.name], field.type, `${path}.${field.name}`);
        } else if (field.hasDefault) {
          writeValue(writer, defaultValue(field.default, field.type),
            field.type, `${path}.${field.name}`);
        } else {
          throw new CodecError(
            `${path}: record ${node.fullname} is missing field "${field.name}" ` +
            'which has no default');
        }
      }
      return;
    }
    case 'union': {
      let index = -1;
      let branchValue = value;
      // Explicit {"branchName": value} form (Avro JSON encoding style).
      if (isPlainObject(value)) {
        const keys = Object.keys(value);
        if (keys.length === 1) {
          const forced = node.branches.findIndex((b) => branchName(b) === keys[0]);
          if (forced >= 0 && matches(value[keys[0]], node.branches[forced])) {
            index = forced;
            branchValue = value[keys[0]];
          }
        }
      }
      if (index < 0) index = node.branches.findIndex((b) => matches(value, b));
      if (index < 0) {
        throw new CodecError(`${path}: value ${describe(value)} matches no branch of ` +
          `union [${node.branches.map(branchName).join(', ')}]`);
      }
      writer.varint(BigInt(index));
      writeValue(writer, branchValue, node.branches[index], path);
      return;
    }
    default:
      throw new CodecError(`${path}: unknown schema kind "${node.kind}"`);
  }
}

function asBuffer(value, path) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new CodecError(`${path}: expected Buffer/Uint8Array, got ${describe(value)}`);
}

// Convert a JSON default into the JS value representation above.
export function defaultValue(json, schema) {
  const node = deref(schema);
  switch (node.kind) {
    case 'long':
      return BigInt(json);
    case 'bytes':
    case 'fixed':
      return Buffer.from([...json].map((ch) => ch.codePointAt(0)));
    case 'array':
      return json.map((item) => defaultValue(item, node.items));
    case 'map':
      return Object.fromEntries(
        Object.entries(json).map(([k, v]) => [k, defaultValue(v, node.values)]));
    case 'record': {
      const out = {};
      for (const field of node.fields) {
        out[field.name] = Object.prototype.hasOwnProperty.call(json, field.name)
          ? defaultValue(json[field.name], field.type)
          : defaultValue(field.default, field.type);
      }
      return out;
    }
    case 'union':
      return defaultValue(json, node.branches[0]);
    default:
      return json;
  }
}

export function encode(value, schema) {
  const writer = new Writer();
  writeValue(writer, value, schema, '$');
  return writer.finish();
}

// ---------------------------------------------------------------- decode

export class Reader {
  constructor(buf, offset = 0) {
    this.buf = buf;
    this.pos = offset;
  }

  get remaining() {
    return this.buf.length - this.pos;
  }

  need(n, what) {
    if (this.remaining < n) {
      throw new CodecError(
        `truncated input: need ${n} byte(s) for ${what}, only ${this.remaining} left`,
        this.pos);
    }
  }

  byte(what) {
    this.need(1, what);
    return this.buf[this.pos++];
  }

  bytes(n, what) {
    this.need(n, what);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return Buffer.from(out);
  }

  varint(what) {
    let zz = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.byte(what);
      zz |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        const value = (zz >> 1n) ^ -(zz & 1n);
        if (value < LONG_MIN || value > LONG_MAX) {
          throw new CodecError(`${what} varint overflows 64 bits`, this.pos);
        }
        return value;
      }
      shift += 7n;
    }
    throw new CodecError(`${what} varint is longer than 10 bytes`, this.pos);
  }

  length(what) {
    const n = this.varint(`${what} length`);
    if (n < 0n) throw new CodecError(`${what} has negative length ${n}`, this.pos);
    if (n > BigInt(this.remaining)) {
      throw new CodecError(
        `${what} claims ${n} bytes but only ${this.remaining} remain`, this.pos);
    }
    return Number(n);
  }
}

function readValue(reader, schema, path) {
  const node = deref(schema);
  switch (node.kind) {
    case 'null':
      return null;
    case 'boolean': {
      const b = reader.byte(`${path} boolean`);
      if (b !== 0 && b !== 1) {
        throw new CodecError(`${path}: invalid boolean byte ${b}`, reader.pos - 1);
      }
      return b === 1;
    }
    case 'int': {
      const v = reader.varint(`${path} int`);
      if (v < (-(2n ** 31n)) || v > 2n ** 31n - 1n) {
        throw new CodecError(`${path}: int value ${v} outside 32-bit range`, reader.pos);
      }
      return Number(v);
    }
    case 'long':
      return reader.varint(`${path} long`);
    case 'float': {
      reader.need(4, `${path} float`);
      const v = reader.buf.readFloatLE(reader.pos);
      reader.pos += 4;
      return v;
    }
    case 'double': {
      reader.need(8, `${path} double`);
      const v = reader.buf.readDoubleLE(reader.pos);
      reader.pos += 8;
      return v;
    }
    case 'bytes':
      return reader.bytes(reader.length(`${path} bytes`), `${path} bytes`);
    case 'string': {
      const raw = reader.bytes(reader.length(`${path} string`), `${path} string`);
      try {
        return utf8Decoder.decode(raw);
      } catch {
        throw new CodecError(`${path}: string is not valid UTF-8`, reader.pos - raw.length);
      }
    }
    case 'fixed':
      return reader.bytes(node.size, `${path} fixed ${node.fullname}`);
    case 'enum': {
      const index = reader.varint(`${path} enum index`);
      if (index < 0n || index >= BigInt(node.symbols.length)) {
        throw new CodecError(
          `${path}: enum ${node.fullname} index ${index} out of range ` +
          `(0..${node.symbols.length - 1})`, reader.pos);
      }
      return node.symbols[Number(index)];
    }
    case 'array': {
      const out = [];
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) {
          out.push(readValue(reader, node.items, `${path}[${out.length}]`));
        }
      });
      return out;
    }
    case 'map': {
      const out = {};
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) {
          const key = readValue(reader, { kind: 'string' }, `${path} key`);
          out[key] = readValue(reader, node.values, `${path}.${key}`);
        }
      });
      return out;
    }
    case 'record': {
      const out = {};
      for (const field of node.fields) {
        out[field.name] = readValue(reader, field.type, `${path}.${field.name}`);
      }
      return out;
    }
    case 'union': {
      const index = reader.varint(`${path} union index`);
      if (index < 0n || index >= BigInt(node.branches.length)) {
        throw new CodecError(
          `${path}: union index ${index} out of range (0..${node.branches.length - 1})`,
          reader.pos);
      }
      return readValue(reader, node.branches[Number(index)], path);
    }
    default:
      throw new CodecError(`${path}: unknown schema kind "${node.kind}"`, reader.pos);
  }
}

// Arrays and maps are a series of blocks: a long count (negative means a
// block byte-size long follows), that many items, terminated by a 0 count.
export function readBlocks(reader, path, readItems) {
  for (;;) {
    const count = reader.varint(`${path} block count`);
    if (count === 0n) return;
    let blockSize = null;
    let n = count;
    if (count < 0n) {
      n = -count;
      blockSize = reader.varint(`${path} block size`);
      if (blockSize < 0n) {
        throw new CodecError(`${path}: negative block size ${blockSize}`, reader.pos);
      }
    }
    if (n > 10_000_000n) {
      throw new CodecError(`${path}: implausible block count ${n}`, reader.pos);
    }
    const start = reader.pos;
    readItems(Number(n));
    if (blockSize !== null && BigInt(reader.pos - start) !== blockSize) {
      throw new CodecError(
        `${path}: block declares ${blockSize} bytes but items consumed ` +
        `${reader.pos - start}`, start);
    }
  }
}

export function decode(buf, schema, offset = 0) {
  const reader = new Reader(buf, offset);
  const value = readValue(reader, schema, '$');
  return { value, bytesRead: reader.pos - offset };
}

// Decode and require the buffer to be consumed exactly.
export function decodeExact(buf, schema) {
  const { value, bytesRead } = decode(buf, schema);
  if (bytesRead !== buf.length) {
    throw new CodecError(
      `${buf.length - bytesRead} trailing byte(s) after value`, bytesRead);
  }
  return value;
}

// Advance past a value without materialising it (used by schema
// resolution to drop writer fields the reader does not want).
export function skipValue(reader, schema, path = '$') {
  const node = deref(schema);
  switch (node.kind) {
    case 'null':
      return;
    case 'boolean':
      reader.byte(`${path} boolean`);
      return;
    case 'int':
    case 'long':
    case 'enum':
      reader.varint(path);
      return;
    case 'float':
      reader.need(4, `${path} float`);
      reader.pos += 4;
      return;
    case 'double':
      reader.need(8, `${path} double`);
      reader.pos += 8;
      return;
    case 'bytes':
    case 'string':
      reader.bytes(reader.length(path), path);
      return;
    case 'fixed':
      reader.bytes(node.size, path);
      return;
    case 'array':
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) skipValue(reader, node.items, path);
      });
      return;
    case 'map':
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) {
          skipValue(reader, { kind: 'string' }, path);
          skipValue(reader, node.values, path);
        }
      });
      return;
    case 'record':
      for (const field of node.fields) skipValue(reader, field.type, path);
      return;
    case 'union': {
      const index = reader.varint(`${path} union index`);
      if (index < 0n || index >= BigInt(node.branches.length)) {
        throw new CodecError(`${path}: union index ${index} out of range`, reader.pos);
      }
      skipValue(reader, node.branches[Number(index)], path);
      return;
    }
    default:
      throw new CodecError(`${path}: unknown schema kind "${node.kind}"`, reader.pos);
  }
}

// ------------------------------------------------------- logical types

// Convert a decoded value into its logical-type presentation (ISO dates,
// decimal strings, ...). Non-logical values pass through recursively.
export function toLogical(value, schema) {
  const node = deref(schema);
  if (value === null || value === undefined) return value;
  switch (node.kind) {
    case 'record': {
      const out = {};
      for (const field of node.fields) {
        out[field.name] = toLogical(value[field.name], field.type);
      }
      return out;
    }
    case 'array':
      return value.map((v) => toLogical(v, node.items));
    case 'map':
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, toLogical(v, node.values)]));
    case 'union': {
      const branch = node.branches.find((b) => matches(value, b));
      return branch ? toLogical(value, branch) : value;
    }
    default:
      break;
  }
  switch (node.logicalType) {
    case 'date': {
      const d = new Date(value * 86_400_000);
      return d.toISOString().slice(0, 10);
    }
    case 'time-millis':
    case 'time-micros': {
      const micros = node.logicalType === 'time-millis'
        ? BigInt(value) * 1000n
        : BigInt(value);
      const ms = Number(micros / 1000n);
      const h = String(Math.floor(ms / 3_600_000)).padStart(2, '0');
      const m = String(Math.floor(ms / 60_000) % 60).padStart(2, '0');
      const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
      return `${h}:${m}:${s}.${String(ms % 1000).padStart(3, '0')}`;
    }
    case 'timestamp-millis':
    case 'local-timestamp-millis':
      return new Date(Number(value)).toISOString();
    case 'timestamp-micros':
    case 'local-timestamp-micros':
      return new Date(Number(BigInt(value) / 1000n)).toISOString();
    case 'decimal':
      return decimalToString(value, node.scale ?? 0);
    case 'duration': {
      const months = value.readUInt32LE(0);
      const days = value.readUInt32LE(4);
      const millis = value.readUInt32LE(8);
      return { months, days, millis };
    }
    default:
      return value;
  }
}

// Decimal logical type: big-endian two's-complement unscaled value.
export function decimalToString(buf, scale) {
  if (buf.length === 0) return '0';
  let unscaled = 0n;
  for (const b of buf) unscaled = (unscaled << 8n) | BigInt(b);
  if (buf[0] & 0x80) unscaled -= 1n << BigInt(buf.length * 8);
  const sign = unscaled < 0n ? '-' : '';
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString()
    .padStart(scale + 1, '0');
  if (scale === 0) return sign + digits;
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

export function decimalFromString(text, scale) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(text).trim());
  if (!m) throw new CodecError(`invalid decimal value ${JSON.stringify(text)}`);
  const frac = (m[3] ?? '').padEnd(scale, '0');
  if (frac.length > scale && /[1-9]/.test(frac.slice(scale))) {
    throw new CodecError(`decimal ${text} has more than ${scale} fractional digits`);
  }
  let unscaled = BigInt(m[2] + frac.slice(0, scale));
  if (m[1] === '-') unscaled = -unscaled;
  if (unscaled === 0n) return Buffer.from([0]);
  const negative = unscaled < 0n;
  let magnitude = negative ? -unscaled : unscaled;
  const bytes = [];
  while (magnitude > 0n) {
    bytes.unshift(Number(magnitude & 0xffn));
    magnitude >>= 8n;
  }
  if (!negative && (bytes[0] & 0x80)) bytes.unshift(0);
  if (negative) {
    // Two's complement in the minimal width that keeps the sign bit set.
    let width = bytes.length;
    let value = (1n << BigInt(width * 8)) + unscaled;
    if (value < (1n << BigInt(width * 8 - 1))) {
      width += 1;
      value = (1n << BigInt(width * 8)) + unscaled;
    }
    const out = Buffer.alloc(width);
    for (let i = width - 1; i >= 0; i--) {
      out[i] = Number(value & 0xffn);
      value >>= 8n;
    }
    return out;
  }
  return Buffer.from(bytes);
}
