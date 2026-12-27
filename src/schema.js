// Apache Avro schema parsing and validation.
//
// parseSchema() turns schema JSON (the form stored in .avsc files and in
// Object Container File headers) into a small node tree the codec walks:
//
//   { kind: 'int' | 'long' | ... , logicalType? }        primitives
//   { kind: 'record', name, fullname, namespace, fields, aliases }
//   { kind: 'enum',   name, fullname, namespace, symbols, default }
//   { kind: 'fixed',  name, fullname, namespace, size }
//   { kind: 'array',  items }   { kind: 'map', values }
//   { kind: 'union',  branches }
//   { kind: 'ref',    name, target }   reference to a named type
//
// Named types are registered by fullname as they are defined, so recursive
// records work and a second definition of the same fullname is an error,
// exactly as the specification requires.

export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

export const PRIMITIVES = new Set([
  'null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string',
]);

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Logical types and the underlying types each may annotate (Avro 1.11+).
const LOGICAL_TYPES = {
  date: ['int'],
  'time-millis': ['int'],
  'time-micros': ['long'],
  'timestamp-millis': ['long'],
  'timestamp-micros': ['long'],
  'local-timestamp-millis': ['long'],
  'local-timestamp-micros': ['long'],
  decimal: ['bytes', 'fixed'],
  uuid: ['string', 'fixed'],
  duration: ['fixed'],
};

function fail(message) {
  throw new SchemaError(message);
}

function checkName(name, what) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    fail(`${what} name ${JSON.stringify(name)} is not a valid Avro name ` +
      '([A-Za-z_][A-Za-z0-9_]*)');
  }
}

// A dotted name is already a fullname; its namespace is everything before
// the last dot. A bare name inherits the enclosing namespace.
function qualify(name, namespaceAttr, enclosingNs, what) {
  if (typeof name !== 'string' || name.length === 0) {
    fail(`${what} requires a non-empty "name"`);
  }
  const dot = name.lastIndexOf('.');
  if (dot >= 0) {
    const ns = name.slice(0, dot);
    const short = name.slice(dot + 1);
    checkName(short, what);
    for (const part of ns.split('.')) checkName(part, `${what} namespace`);
    return { name: short, fullname: name, namespace: ns };
  }
  checkName(name, what);
  const ns = namespaceAttr !== undefined ? namespaceAttr : enclosingNs;
  if (ns !== undefined && ns !== null && ns !== '') {
    if (typeof ns !== 'string') fail(`${what} "namespace" must be a string`);
    for (const part of ns.split('.')) checkName(part, `${what} namespace`);
    return { name, fullname: `${ns}.${name}`, namespace: ns };
  }
  return { name, fullname: name, namespace: null };
}

function qualifyAliases(aliases, namespace, what) {
  if (aliases === undefined) return [];
  if (!Array.isArray(aliases) || aliases.some((a) => typeof a !== 'string')) {
    fail(`${what} "aliases" must be an array of strings`);
  }
  return aliases.map((a) =>
    a.includes('.') || !namespace ? a : `${namespace}.${a}`);
}

function checkLogical(node, json) {
  const logicalType = json.logicalType;
  if (logicalType === undefined) return;
  if (typeof logicalType !== 'string') fail('"logicalType" must be a string');
  const allowed = LOGICAL_TYPES[logicalType];
  // Unknown logical types are ignored by readers per spec; keep the
  // annotation but do not reject the schema.
  if (allowed && !allowed.includes(node.kind)) {
    fail(`logical type "${logicalType}" cannot annotate "${node.kind}" ` +
      `(allowed on: ${allowed.join(', ')})`);
  }
  node.logicalType = logicalType;
  if (logicalType === 'decimal') {
    const { precision, scale = 0 } = json;
    if (!Number.isInteger(precision) || precision <= 0) {
      fail('decimal logical type requires a positive integer "precision"');
    }
    if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
      fail('decimal "scale" must be an integer between 0 and precision');
    }
    node.precision = precision;
    node.scale = scale;
  }
  if (logicalType === 'uuid' && node.kind === 'fixed' && node.size !== 16) {
    fail('uuid logical type on fixed requires size 16');
  }
  if (logicalType === 'duration' && node.size !== 12) {
    fail('duration logical type requires fixed size 12');
  }
}

class Parser {
  constructor() {
    this.named = new Map(); // fullname -> node
  }

  resolveRef(name, enclosingNs) {
    const candidates = name.includes('.')
      ? [name]
      : [enclosingNs ? `${enclosingNs}.${name}` : null, name].filter(Boolean);
    for (const candidate of candidates) {
      const target = this.named.get(candidate);
      if (target) return { kind: 'ref', name: candidate, target };
    }
    fail(`undefined type name "${name}"` +
      (enclosingNs ? ` (looked in namespace "${enclosingNs}" and root)` : ''));
  }

  register(node) {
    if (this.named.has(node.fullname)) {
      fail(`duplicate definition of named type "${node.fullname}"`);
    }
    this.named.set(node.fullname, node);
  }

  parse(json, enclosingNs) {
    if (typeof json === 'string') {
      if (PRIMITIVES.has(json)) return { kind: json };
      return this.resolveRef(json, enclosingNs);
    }
    if (Array.isArray(json)) return this.parseUnion(json, enclosingNs);
    if (json === null || typeof json !== 'object') {
      fail(`schema must be a string, object or array, got ${JSON.stringify(json)}`);
    }
    const type = json.type;
    if (Array.isArray(type)) return this.parseUnion(type, enclosingNs);
    if (typeof type === 'object' && type !== null) {
      return this.parse(type, enclosingNs);
    }
    if (typeof type !== 'string') fail('schema object requires a string "type"');
    if (PRIMITIVES.has(type)) {
      const node = { kind: type };
      checkLogical(node, json);
      return node;
    }
    switch (type) {
      case 'record':
      case 'error':
        return this.parseRecord(json, enclosingNs);
      case 'enum':
        return this.parseEnum(json, enclosingNs);
      case 'fixed':
        return this.parseFixed(json, enclosingNs);
      case 'array': {
        if (json.items === undefined) fail('array schema requires "items"');
        return { kind: 'array', items: this.parse(json.items, enclosingNs) };
      }
      case 'map': {
        if (json.values === undefined) fail('map schema requires "values"');
        return { kind: 'map', values: this.parse(json.values, enclosingNs) };
      }
      default:
        // {"type": "com.example.Foo"} is a reference to a named type.
        return this.resolveRef(type, enclosingNs);
    }
  }

  parseUnion(branches, enclosingNs) {
    if (branches.length === 0) fail('union must have at least one branch');
    const parsed = branches.map((b) => this.parse(b, enclosingNs));
    const seen = new Set();
    for (const branch of parsed) {
      if (branch.kind === 'union') fail('unions may not directly contain unions');
      // Duplicate branch types are only allowed for named types whose
      // fullnames differ.
      const key = branch.kind === 'ref'
        ? `ref:${branch.name}`
        : ['record', 'enum', 'fixed'].includes(branch.kind)
          ? `${branch.kind}:${branch.fullname}`
          : branch.kind;
      if (seen.has(key)) fail(`union contains duplicate type "${key}"`);
      seen.add(key);
    }
    return { kind: 'union', branches: parsed };
  }

  parseRecord(json, enclosingNs) {
    const { name, fullname, namespace } =
      qualify(json.name, json.namespace, enclosingNs, 'record');
    const node = {
      kind: 'record',
      name,
      fullname,
      namespace,
      aliases: qualifyAliases(json.aliases, namespace, 'record'),
      fields: [],
    };
    // Register before parsing fields so the record can reference itself.
    this.register(node);
    if (!Array.isArray(json.fields)) {
      fail(`record "${fullname}" requires a "fields" array`);
    }
    const fieldNames = new Set();
    for (const field of json.fields) {
      if (field === null || typeof field !== 'object') {
        fail(`record "${fullname}" has a non-object field`);
      }
      checkName(field.name, 'field');
      if (fieldNames.has(field.name)) {
        fail(`record "${fullname}" has duplicate field "${field.name}"`);
      }
      fieldNames.add(field.name);
      if (field.type === undefined) {
        fail(`field "${field.name}" of record "${fullname}" requires a "type"`);
      }
      const parsedField = {
        name: field.name,
        type: this.parse(field.type, namespace),
        aliases: Array.isArray(field.aliases) ? [...field.aliases] : [],
        order: field.order ?? 'ascending',
        hasDefault: Object.prototype.hasOwnProperty.call(field, 'default'),
        default: field.default,
      };
      if (!['ascending', 'descending', 'ignore'].includes(parsedField.order)) {
        fail(`field "${field.name}" has invalid "order" ${JSON.stringify(field.order)}`);
      }
      if (parsedField.hasDefault) {
        validateDefault(parsedField.default, parsedField.type,
          `${fullname}.${field.name}`);
      }
      node.fields.push(parsedField);
    }
    return node;
  }

  parseEnum(json, enclosingNs) {
    const { name, fullname, namespace } =
      qualify(json.name, json.namespace, enclosingNs, 'enum');
    if (!Array.isArray(json.symbols) || json.symbols.length === 0) {
      fail(`enum "${fullname}" requires a non-empty "symbols" array`);
    }
    const seen = new Set();
    for (const symbol of json.symbols) {
      checkName(symbol, 'enum symbol');
      if (seen.has(symbol)) fail(`enum "${fullname}" repeats symbol "${symbol}"`);
      seen.add(symbol);
    }
    if (json.default !== undefined && !seen.has(json.default)) {
      fail(`enum "${fullname}" default ${JSON.stringify(json.default)} ` +
        'is not one of its symbols');
    }
    const node = {
      kind: 'enum',
      name,
      fullname,
      namespace,
      aliases: qualifyAliases(json.aliases, namespace, 'enum'),
      symbols: [...json.symbols],
      default: json.default,
    };
    this.register(node);
    return node;
  }

  parseFixed(json, enclosingNs) {
    const { name, fullname, namespace } =
      qualify(json.name, json.namespace, enclosingNs, 'fixed');
    if (!Number.isInteger(json.size) || json.size < 0) {
      fail(`fixed "${fullname}" requires a non-negative integer "size"`);
    }
    const node = {
      kind: 'fixed',
      name,
      fullname,
      namespace,
      aliases: qualifyAliases(json.aliases, namespace, 'fixed'),
      size: json.size,
    };
    checkLogical(node, json);
    this.register(node);
    return node;
  }
}

// Field defaults are JSON values; a union default must match the first
// branch, and bytes/fixed defaults are strings whose code points are the
// byte values. Catching a bad default at parse time beats failing on the
// first record that needs it.
export function validateDefault(value, schema, where) {
  const node = deref(schema);
  const bad = (why) => fail(`invalid default for ${where}: ${why}`);
  switch (node.kind) {
    case 'null':
      if (value !== null) bad('expected null');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') bad('expected a boolean');
      break;
    case 'int':
      if (!Number.isInteger(value) || value < (-(2 ** 31)) || value > 2 ** 31 - 1) {
        bad('expected a 32-bit integer');
      }
      break;
    case 'long':
      if (!Number.isInteger(value)) bad('expected an integer');
      break;
    case 'float':
    case 'double':
      if (typeof value !== 'number') bad('expected a number');
      break;
    case 'string':
      if (typeof value !== 'string') bad('expected a string');
      break;
    case 'bytes':
    case 'fixed': {
      if (typeof value !== 'string') bad('expected a string of byte code points');
      for (const ch of value) {
        if (ch.codePointAt(0) > 255) bad('byte code points must be <= 255');
      }
      if (node.kind === 'fixed' && value.length !== node.size) {
        bad(`expected ${node.size} bytes, got ${value.length}`);
      }
      break;
    }
    case 'enum':
      if (!node.symbols.includes(value)) {
        bad(`${JSON.stringify(value)} is not a symbol of ${node.fullname}`);
      }
      break;
    case 'array':
      if (!Array.isArray(value)) bad('expected an array');
      value.forEach((item, i) => validateDefault(item, node.items, `${where}[${i}]`));
      break;
    case 'map':
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        bad('expected an object');
      }
      for (const [k, v] of Object.entries(value)) {
        validateDefault(v, node.values, `${where}.${k}`);
      }
      break;
    case 'record': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        bad('expected an object');
      }
      for (const field of node.fields) {
        if (Object.prototype.hasOwnProperty.call(value, field.name)) {
          validateDefault(value[field.name], field.type, `${where}.${field.name}`);
        } else if (!field.hasDefault) {
          bad(`missing field "${field.name}" which has no default`);
        }
      }
      break;
    }
    case 'union':
      validateDefault(value, node.branches[0], where);
      break;
    default:
      bad(`unknown schema kind "${node.kind}"`);
  }
}

export function deref(schema) {
  return schema.kind === 'ref' ? schema.target : schema;
}

// Accepts schema JSON as an object/array/string, or a JSON text string
// that parses to one of those. A bare primitive name stays a name.
export function parseSchema(input) {
  let json = input;
  if (typeof input === 'string' && !PRIMITIVES.has(input)) {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
      try {
        json = JSON.parse(trimmed);
      } catch (err) {
        fail(`schema is not valid JSON: ${err.message}`);
      }
    }
  }
  return new Parser().parse(json, null);
}

// Parsing Canonical Form (Avro spec): the minimal schema text used for
// fingerprinting — doc/default/order/aliases stripped, names expanded to
// fullnames, attributes in name/type/fields/symbols/items/values/size
// order, no whitespace.
export function canonicalForm(schema) {
  return JSON.stringify(canonical(schema));
}

function canonical(schema) {
  switch (schema.kind) {
    case 'ref':
      return schema.name;
    case 'record':
      return {
        name: schema.fullname,
        type: 'record',
        fields: schema.fields.map((f) => ({ name: f.name, type: canonical(f.type) })),
      };
    case 'enum':
      return { name: schema.fullname, type: 'enum', symbols: schema.symbols };
    case 'fixed':
      return { name: schema.fullname, type: 'fixed', size: schema.size };
    case 'array':
      return { type: 'array', items: canonical(schema.items) };
    case 'map':
      return { type: 'map', values: canonical(schema.values) };
    case 'union':
      return schema.branches.map(canonical);
    default:
      return schema.kind;
  }
}

// Human-readable one-line type label, e.g. "array<map<long>>" or a fullname.
export function typeLabel(schema) {
  switch (schema.kind) {
    case 'ref':
      return schema.name;
    case 'record':
    case 'enum':
    case 'fixed':
      return schema.fullname;
    case 'array':
      return `array<${typeLabel(schema.items)}>`;
    case 'map':
      return `map<${typeLabel(schema.values)}>`;
    case 'union':
      return schema.branches.map(typeLabel).join(' | ');
    default:
      return schema.logicalType
        ? `${schema.kind} (${schema.logicalType})`
        : schema.kind;
  }
}
