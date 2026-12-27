// Avro Object Container Files (.avro): a header carrying the writer
// schema and codec, then blocks of serialized records, each block
// followed by a 16-byte sync marker so readers can resynchronise and
// split files for parallel processing.
//
//   header: magic "Obj\x01", metadata map<string,bytes>, sync (16 bytes)
//   block:  long object count, long byte size, (compressed) data, sync
//
// Codecs: "null" and "deflate" (raw DEFLATE, RFC 1951). "snappy" files
// are recognised and reported, but not decoded — snappy in Avro uses
// xerial framing plus a CRC that this zero-dependency tool deliberately
// leaves to full Avro implementations.

import { randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { parseSchema } from './schema.js';
import { CodecError, Reader, decode, encode } from './codec.js';
import { decodeResolved } from './resolve.js';

export const MAGIC = Buffer.from([0x4f, 0x62, 0x6a, 0x01]); // "Obj\x01"
export const SUPPORTED_CODECS = ['null', 'deflate'];

const MAP_STRING_BYTES = {
  kind: 'map',
  values: { kind: 'bytes' },
};

export class ContainerError extends Error {
  constructor(message, offset) {
    super(offset === undefined ? message : `${message} (at byte offset ${offset})`);
    this.name = 'ContainerError';
    this.offset = offset;
  }
}

// --------------------------------------------------------------- writing

export function writeContainer({
  schema,
  schemaJson,
  codec = 'null',
  sync = randomBytes(16),
  blocks,
  metadata = {},
}) {
  if (!SUPPORTED_CODECS.includes(codec)) {
    throw new ContainerError(
      `unsupported codec "${codec}" for writing (supported: ${SUPPORTED_CODECS.join(', ')})`);
  }
  if (!Buffer.isBuffer(sync) || sync.length !== 16) {
    throw new ContainerError('sync marker must be a 16-byte Buffer');
  }
  const meta = { ...metadata, 'avro.schema': Buffer.from(schemaJson, 'utf8') };
  if (codec !== 'null') meta['avro.codec'] = Buffer.from(codec, 'utf8');
  for (const [k, v] of Object.entries(meta)) {
    if (!Buffer.isBuffer(v)) meta[k] = Buffer.from(String(v), 'utf8');
  }

  const parts = [MAGIC, encode(meta, MAP_STRING_BYTES), sync];
  for (const block of blocks) {
    if (block.length === 0) continue;
    const raw = Buffer.concat(block.map((record) => encode(record, schema)));
    const data = codec === 'deflate' ? deflateRawSync(raw) : raw;
    parts.push(encode(BigInt(block.length), { kind: 'long' }));
    parts.push(encode(BigInt(data.length), { kind: 'long' }));
    parts.push(data, sync);
  }
  return Buffer.concat(parts);
}

// --------------------------------------------------------------- reading

function readHeader(buf) {
  if (buf.length < 4 || !buf.subarray(0, 4).equals(MAGIC)) {
    throw new ContainerError(
      'not an Avro Object Container File (missing "Obj\\x01" magic)', 0);
  }
  let metadata;
  let pos;
  try {
    const decoded = decode(buf, MAP_STRING_BYTES, 4);
    metadata = decoded.value;
    pos = 4 + decoded.bytesRead;
  } catch (err) {
    throw new ContainerError(`corrupt header metadata: ${err.message}`, 4);
  }
  if (buf.length - pos < 16) {
    throw new ContainerError('truncated header: sync marker missing', pos);
  }
  const sync = Buffer.from(buf.subarray(pos, pos + 16));
  pos += 16;

  const schemaJson = metadata['avro.schema']?.toString('utf8');
  if (!schemaJson) {
    throw new ContainerError('header metadata has no "avro.schema" entry', 4);
  }
  let schema;
  try {
    schema = parseSchema(schemaJson);
  } catch (err) {
    throw new ContainerError(`header schema is invalid: ${err.message}`, 4);
  }
  const codec = metadata['avro.codec']?.toString('utf8') ?? 'null';
  return { metadata, sync, schemaJson, schema, codec, headerBytes: pos };
}

// Walk the block structure without decoding records. Returns block
// descriptors plus any structural issues found; never throws for block
// problems so `check` can report everything wrong in one pass.
function walkBlocks(buf, header) {
  const blocks = [];
  const issues = [];
  const reader = new Reader(buf, header.headerBytes);
  while (reader.remaining > 0) {
    const blockOffset = reader.pos;
    let count;
    let size;
    try {
      count = reader.varint('block object count');
      size = reader.varint('block byte size');
    } catch (err) {
      issues.push({ offset: blockOffset, message: `truncated block header: ${err.message}` });
      break;
    }
    if (count < 0n) {
      issues.push({ offset: blockOffset, message: `negative block object count ${count}` });
      break;
    }
    if (size < 0n || size > BigInt(reader.remaining)) {
      issues.push({
        offset: blockOffset,
        message: `block declares ${size} data bytes but only ` +
          `${reader.remaining} remain in the file`,
      });
      break;
    }
    const dataOffset = reader.pos;
    const data = buf.subarray(dataOffset, dataOffset + Number(size));
    reader.pos += Number(size);
    if (reader.remaining < 16) {
      issues.push({
        offset: reader.pos,
        message: 'truncated file: sync marker after block is missing',
      });
      blocks.push({ offset: blockOffset, count: Number(count), size: Number(size), dataOffset, data, syncOk: false });
      break;
    }
    const syncOk = buf.subarray(reader.pos, reader.pos + 16).equals(header.sync);
    if (!syncOk) {
      issues.push({
        offset: reader.pos,
        message: 'sync marker mismatch — block data is corrupt or the ' +
          'file was spliced from another container',
      });
    }
    reader.pos += 16;
    blocks.push({
      offset: blockOffset,
      count: Number(count),
      size: Number(size),
      dataOffset,
      data: Buffer.from(data),
      syncOk,
    });
  }
  return { blocks, issues };
}

function decompress(block, codec) {
  if (codec === 'null') return block.data;
  if (codec === 'deflate') {
    try {
      return inflateRawSync(block.data);
    } catch (err) {
      throw new ContainerError(
        `deflate block at offset ${block.offset} does not inflate: ${err.message}`,
        block.dataOffset);
    }
  }
  throw new ContainerError(
    `codec "${codec}" is not supported by this tool ` +
    `(supported: ${SUPPORTED_CODECS.join(', ')})`);
}

export function readContainer(buf, { readerSchema = null } = {}) {
  const header = readHeader(buf);
  const { blocks, issues } = walkBlocks(buf, header);
  if (issues.length > 0) {
    throw new ContainerError(issues[0].message, issues[0].offset);
  }
  const records = [];
  const blockInfo = [];
  for (const block of blocks) {
    const raw = decompress(block, header.codec);
    let pos = 0;
    for (let i = 0; i < block.count; i++) {
      try {
        const decoded = readerSchema
          ? decodeResolved(raw, header.schema, readerSchema, pos)
          : decode(raw, header.schema, pos);
        records.push(decoded.value);
        pos += decoded.bytesRead;
      } catch (err) {
        throw new ContainerError(
          `record ${records.length} in block at offset ${block.offset} ` +
          `failed to decode: ${err.message}`, block.dataOffset + pos);
      }
    }
    if (pos !== raw.length) {
      throw new ContainerError(
        `block at offset ${block.offset} holds ${block.count} record(s) ` +
        `consuming ${pos} of ${raw.length} bytes — ${raw.length - pos} ` +
        'unaccounted byte(s)', block.dataOffset + pos);
    }
    blockInfo.push({
      offset: block.offset,
      count: block.count,
      size: block.size,
      uncompressedSize: raw.length,
      syncOk: block.syncOk,
    });
  }
  return {
    metadata: header.metadata,
    schemaJson: header.schemaJson,
    schema: header.schema,
    codec: header.codec,
    sync: header.sync,
    headerBytes: header.headerBytes,
    blocks: blockInfo,
    records,
  };
}

// Full audit for `avroforge check`: structure, sync markers, codec and
// every record decoded. Collects issues instead of throwing.
export function checkContainer(buf) {
  let header;
  try {
    header = readHeader(buf);
  } catch (err) {
    return { ok: false, issues: [{ offset: err.offset ?? 0, message: err.message }] };
  }
  const { blocks, issues } = walkBlocks(buf, header);
  let recordCount = 0;
  if (!SUPPORTED_CODECS.includes(header.codec)) {
    issues.push({
      offset: 4,
      message: `codec "${header.codec}" cannot be verified by this tool ` +
        `(supported: ${SUPPORTED_CODECS.join(', ')})`,
    });
  } else {
    for (const block of blocks) {
      let raw;
      try {
        raw = decompress(block, header.codec);
      } catch (err) {
        issues.push({ offset: block.dataOffset, message: err.message });
        continue;
      }
      let pos = 0;
      let decodedInBlock = 0;
      for (let i = 0; i < block.count; i++) {
        try {
          const decoded = decode(raw, header.schema, pos);
          pos += decoded.bytesRead;
          decodedInBlock++;
        } catch (err) {
          issues.push({
            offset: block.dataOffset + pos,
            message: `record ${recordCount + decodedInBlock} in block at ` +
              `offset ${block.offset} failed to decode: ${err.message}`,
          });
          break;
        }
      }
      if (decodedInBlock === block.count && pos !== raw.length) {
        issues.push({
          offset: block.dataOffset + pos,
          message: `block at offset ${block.offset} has ${raw.length - pos} ` +
            'unaccounted byte(s) after its records',
        });
      }
      recordCount += decodedInBlock;
    }
  }
  return {
    ok: issues.length === 0,
    issues,
    codec: header.codec,
    schemaJson: header.schemaJson,
    blockCount: blocks.length,
    recordCount,
    declaredRecords: blocks.reduce((sum, b) => sum + b.count, 0),
  };
}

export { CodecError };
