# AvroForge

A zero-dependency Apache Avro toolkit for Node.js: schema parser and
validator, binary codec, schema-resolution reader (schema evolution),
and Object Container File (`.avro`) reader/writer/auditor, with a CLI
for inspecting and converting real Avro files.

Avro is everywhere in data pipelines — Kafka, Spark, Hadoop — but the
files are opaque: a schema in the header, then blocks of zig-zag varints
separated by sync markers. When a consumer breaks at 3 a.m. you need to
answer three questions fast: *what schema is actually in this file, are
the records intact, and can my new reader schema read this old data?*
AvroForge answers all three without pulling in a dependency tree.

```console
$ avroforge demo orders.avro
wrote orders.avro (669 bytes, deflate, 2 records)

$ avroforge info orders.avro
codec:   deflate
header:  594 bytes
blocks:  1
  #0 offset 594: 2 record(s), 57 byte(s) (103.6% of raw), sync ok
records: 2
schema:
  record shop.events.Order
    id: long
    customer: string
    status: shop.events.Status
    total: bytes (decimal)
    placed_on: int (date)
    tags: array<string> = []
    note: null | string = null

$ avroforge dump --logical orders.avro
{"id":1001,"customer":"Ayesha","status":"PAID","total":"249.99","placed_on":"2026-12-20","tags":["priority"],"note":"gift wrap"}
{"id":1002,"customer":"Bilal","status":"PLACED","total":"59.50","placed_on":"2026-12-21","tags":[],"note":null}

$ avroforge check orders.avro
OK: 2 record(s) in 1 block(s), codec deflate, all sync markers and records valid
```

## Commands

| Command | What it does |
| --- | --- |
| `avroforge info <file\|-> [--json]` | Codec, header size, block layout, record count, schema summary |
| `avroforge schema <file\|-> [--canonical]` | Print the writer schema, or its Parsing Canonical Form |
| `avroforge dump <file\|-> [--logical] [--reader r.avsc]` | Records as JSON lines; `--logical` renders dates/decimals/timestamps readably, `--reader` reads through a newer reader schema |
| `avroforge check <file\|-> [--json]` | Audit structure, sync markers, codec and every record; exit 1 on any issue (CI-friendly) |
| `avroforge validate <schema.avsc\|->` | Validate a schema and print its canonical form |
| `avroforge encode --schema s.avsc --in records.jsonl --out f.avro [--codec deflate] [--block-size N]` | Build a container file from JSON lines |
| `avroforge demo [file.avro]` | Generate a sample file (or describe one in memory) |

Records print as JSON lines. `bytes`/`fixed` values print as
`{"$bytes":"<base64>"}` and `encode` accepts the same form, so
`dump | encode` round-trips. Longs print as numbers when they fit in a
safe integer and as strings beyond that — no silent precision loss.
Decimal logical types accept and print plain decimal strings
(`"249.99"`).

## Schema evolution

The interesting part of Avro is resolution: reading old data with a new
schema. `dump --reader` (and `decodeResolved` in the library) implement
the specification's rules:

- reader fields missing from the writer are filled from their defaults
  (and it is an error, not a silent `undefined`, when there is none);
- writer fields the reader dropped are skipped byte-exactly;
- numeric promotion `int → long → float → double`, plus
  `string ↔ bytes`;
- field and record renames through `aliases`;
- enum symbols removed in the reader fall back to the reader enum's
  `default`;
- promotion inside arrays, maps and unions.

```console
$ avroforge dump --reader order-v2.avsc orders.avro   # v2 adds a defaulted field
```

## Library use

```js
import {
  parseSchema, encode, decodeExact, decodeResolved,
  readContainer, writeContainer, checkContainer,
} from 'avroforge';

const schema = parseSchema(schemaJson);
const buf = encode({ id: 1n, item: 'book' }, schema);
const value = decodeExact(buf, schema);

const { records, codec } = readContainer(fileBuffer);
const report = checkContainer(fileBuffer); // { ok, issues, ... }
```

Value representation: `long` decodes to `BigInt` (encode accepts
`number` or `BigInt`), `bytes`/`fixed` are `Buffer`s, records and maps
are plain objects, unions are the branch value itself. On encode, the
first union branch the value matches wins; force one with the Avro JSON
form `{ "branchName": value }`.

## Design decisions

- **Strict decoding.** Truncated input, overlong varints, out-of-range
  enum/union indexes, invalid UTF-8, negative lengths and array/map
  block sizes that disagree with the bytes consumed are all errors with
  a byte offset. A lenient decoder turns corruption into wrong data.
- **Defaults validated at parse time.** A field default that does not
  match its type (including the first-branch rule for unions and
  byte-code-point strings for `bytes`) fails when the schema is parsed,
  not on the first record that needs it.
- **BigInt for `long`.** Avro longs are 64-bit; JavaScript numbers are
  not. Decoding to `BigInt` keeps `9007199254740993` exact end to end.
- **Audit collects, read throws.** `check` walks the whole file and
  reports every structural problem with offsets; `readContainer` fails
  on the first. Different jobs, different failure modes.
- **Codecs: `null` and `deflate`.** `snappy` files are recognised and
  reported clearly, but not decoded — Avro snappy uses xerial framing
  plus a CRC, and faking it would be worse than saying so.

## Compatibility

Verified against the official Apache Avro implementation for Python in
both directions: files written by `avro` (null and deflate codecs,
decimal/date logical types, longs beyond 2^53) read and audit cleanly
here, and files written by AvroForge read back identically there.

## Running

Requires Node.js 18+. No dependencies to install.

```console
$ node src/cli.js demo
$ npm test        # 25 tests, node:test
```

## Layout

```
src/schema.js   schema parsing/validation, canonical form
src/codec.js    binary encode/decode, logical types, decimal conversion
src/resolve.js  writer→reader schema resolution
src/ocf.js      Object Container File read/write/audit
src/cli.js      command-line interface
tests/          node:test suite
```

## Tech stack

JavaScript (ES modules), Node.js standard library only
(`node:zlib` for the deflate codec, `node:test` for tests).

## License

MIT
