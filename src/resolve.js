// Schema resolution: read data written with one schema using another,
// following the Avro specification's resolution rules. This is the
// machinery behind schema evolution — adding a field with a default,
// dropping a field, promoting int -> long -> double, renaming through
// aliases, and so on — without rewriting stored data.

import { deref, typeLabel } from './schema.js';
import { CodecError, Reader, decode, defaultValue, readBlocks, skipValue }
  from './codec.js';

export class ResolutionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ResolutionError';
  }
}

const PROMOTIONS = {
  int: ['long', 'float', 'double'],
  long: ['float', 'double'],
  float: ['double'],
  string: ['bytes'],
  bytes: ['string'],
};

function namedMatches(writer, reader) {
  return writer.fullname === reader.fullname ||
    (reader.aliases ?? []).includes(writer.fullname);
}

// Can values written as `writer` be read as `reader` at all? Used to pick
// a union branch before consuming any bytes.
export function resolvable(writer, reader) {
  const w = deref(writer);
  const r = deref(reader);
  if (r.kind === 'union') return r.branches.some((b) => resolvable(w, b));
  if (w.kind === 'union') return w.branches.every((b) => resolvable(b, r));
  if (w.kind === r.kind) {
    if (['record', 'enum', 'fixed'].includes(w.kind)) {
      if (!namedMatches(w, r)) return false;
      if (w.kind === 'fixed') return w.size === r.size;
      return true;
    }
    if (w.kind === 'array') return resolvable(w.items, r.items);
    if (w.kind === 'map') return resolvable(w.values, r.values);
    return true;
  }
  return (PROMOTIONS[w.kind] ?? []).includes(r.kind);
}

function convert(reader, writer, readerSchema, path) {
  const w = deref(writer);
  const r = deref(readerSchema);

  if (w.kind === 'union') {
    const index = reader.varint(`${path} union index`);
    if (index < 0n || index >= BigInt(w.branches.length)) {
      throw new CodecError(
        `${path}: union index ${index} out of range`, reader.pos);
    }
    return convert(reader, w.branches[Number(index)], readerSchema, path);
  }
  if (r.kind === 'union') {
    const branch = r.branches.find((b) => resolvable(w, b));
    if (!branch) {
      throw new ResolutionError(
        `${path}: writer type ${typeLabel(w)} matches no branch of reader ` +
        `union [${r.branches.map(typeLabel).join(', ')}]`);
    }
    return convert(reader, w, branch, path);
  }

  if (w.kind !== r.kind) {
    if (!(PROMOTIONS[w.kind] ?? []).includes(r.kind)) {
      throw new ResolutionError(
        `${path}: cannot read writer ${typeLabel(w)} as reader ${typeLabel(r)}`);
    }
    const { value, bytesRead } = decode(reader.buf, w, reader.pos);
    reader.pos += bytesRead;
    return promote(value, w.kind, r.kind, path);
  }

  switch (w.kind) {
    case 'record':
      return convertRecord(reader, w, r, path);
    case 'enum': {
      if (!namedMatches(w, r)) {
        throw new ResolutionError(
          `${path}: enum ${w.fullname} does not match reader enum ${r.fullname}`);
      }
      const index = reader.varint(`${path} enum index`);
      if (index < 0n || index >= BigInt(w.symbols.length)) {
        throw new CodecError(
          `${path}: enum ${w.fullname} index ${index} out of range`, reader.pos);
      }
      const symbol = w.symbols[Number(index)];
      if (r.symbols.includes(symbol)) return symbol;
      if (r.default !== undefined) return r.default;
      throw new ResolutionError(
        `${path}: symbol "${symbol}" of writer enum ${w.fullname} is not in ` +
        `reader enum ${r.fullname} and the reader enum has no default`);
    }
    case 'fixed': {
      if (!namedMatches(w, r)) {
        throw new ResolutionError(
          `${path}: fixed ${w.fullname} does not match reader fixed ${r.fullname}`);
      }
      if (w.size !== r.size) {
        throw new ResolutionError(
          `${path}: fixed ${w.fullname} size ${w.size} != reader size ${r.size}`);
      }
      return reader.bytes(w.size, `${path} fixed`);
    }
    case 'array': {
      const out = [];
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) {
          out.push(convert(reader, w.items, r.items, `${path}[${out.length}]`));
        }
      });
      return out;
    }
    case 'map': {
      const out = {};
      readBlocks(reader, path, (count) => {
        for (let i = 0; i < count; i++) {
          const { value: key, bytesRead } =
            decode(reader.buf, { kind: 'string' }, reader.pos);
          reader.pos += bytesRead;
          out[key] = convert(reader, w.values, r.values, `${path}.${key}`);
        }
      });
      return out;
    }
    default: {
      const { value, bytesRead } = decode(reader.buf, w, reader.pos);
      reader.pos += bytesRead;
      return value;
    }
  }
}

function promote(value, from, to, path) {
  if (from === 'int' && to === 'long') return BigInt(value);
  if ((from === 'int' || from === 'long' || from === 'float') &&
      (to === 'float' || to === 'double')) {
    return Number(value);
  }
  if (from === 'string' && to === 'bytes') return Buffer.from(value, 'utf8');
  if (from === 'bytes' && to === 'string') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(value);
    } catch {
      throw new ResolutionError(`${path}: bytes value is not valid UTF-8 ` +
        'for reader string');
    }
  }
  throw new ResolutionError(`${path}: cannot promote ${from} to ${to}`);
}

function convertRecord(reader, writer, readerSchema, path) {
  if (!namedMatches(writer, readerSchema)) {
    throw new ResolutionError(
      `${path}: record ${writer.fullname} does not match reader record ` +
      `${readerSchema.fullname} (aliases: ${readerSchema.aliases.join(', ') || 'none'})`);
  }
  const values = new Map();
  for (const writerField of writer.fields) {
    const readerField = readerSchema.fields.find((f) =>
      f.name === writerField.name || f.aliases.includes(writerField.name));
    if (readerField) {
      values.set(readerField.name,
        convert(reader, writerField.type, readerField.type,
          `${path}.${writerField.name}`));
    } else {
      // Field dropped in the reader schema: skip its bytes.
      skipValue(reader, writerField.type, `${path}.${writerField.name}`);
    }
  }
  const out = {};
  for (const readerField of readerSchema.fields) {
    if (values.has(readerField.name)) {
      out[readerField.name] = values.get(readerField.name);
    } else if (readerField.hasDefault) {
      out[readerField.name] =
        defaultValue(readerField.default, readerField.type);
    } else {
      throw new ResolutionError(
        `${path}: reader field "${readerField.name}" of ${readerSchema.fullname} ` +
        'is absent from the writer schema and has no default');
    }
  }
  return out;
}

// Decode one value written with writerSchema, presented as readerSchema.
export function decodeResolved(buf, writerSchema, readerSchema, offset = 0) {
  const reader = new Reader(buf, offset);
  const value = convert(reader, writerSchema, readerSchema, '$');
  return { value, bytesRead: reader.pos - offset };
}
