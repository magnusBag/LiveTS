/**
 * JSON Schema → fast-check arbitrary, for generating event payloads from the
 * Standard JSON Schema that zod, arktype and others expose
 * (`schema['~standard'].jsonSchema.input()`).
 *
 * Covers the subset event payloads use: type (incl. arrays of types), const,
 * enum, anyOf/oneOf, single-entry allOf, local $ref, number bounds, string
 * length/pattern/format, arrays (items, prefixItems, min/maxItems) and
 * objects (properties, required). Anything else throws
 * UnsupportedSchemaError naming the path, so the caller can ask for an
 * explicit arbitrary instead.
 */

import fc from 'fast-check';
import type { StandardSchemaV1 } from '@magnusbag/livets-core';

type JsonSchema = boolean | { [key: string]: unknown };

export class UnsupportedSchemaError extends Error {
  constructor(
    readonly path: string,
    reason: string
  ) {
    super(`${path === '' ? '(root)' : path}: ${reason}`);
    this.name = 'UnsupportedSchemaError';
  }
}

interface StandardJsonSchemaProps {
  jsonSchema?: {
    input?: (options: { target: string }) => unknown;
  };
}

/**
 * The JSON Schema of a Standard Schema's input, if the library exposes one
 * (Standard JSON Schema). Returns undefined otherwise.
 */
export function standardJsonSchema(schema: StandardSchemaV1): JsonSchema | undefined {
  const props = schema['~standard'] as StandardSchemaV1['~standard'] & StandardJsonSchemaProps;
  const input = props.jsonSchema?.input;
  if (typeof input !== 'function') return undefined;
  for (const target of ['draft-2020-12', 'draft-07']) {
    try {
      const result = input.call(props.jsonSchema, { target });
      if (result !== undefined) return result as JsonSchema;
    } catch {
      // try the next target
    }
  }
  return undefined;
}

/** A fast-check arbitrary for values matching `schema`. */
export function arbitraryFromJsonSchema(schema: JsonSchema): fc.Arbitrary<unknown> {
  return build(schema, schema, '', 0);
}

const INT32_MIN = -0x80000000;
const INT32_MAX = 0x7fffffff;
const MAX_DEPTH = 8;

function build(
  schema: JsonSchema,
  root: JsonSchema,
  path: string,
  depth: number
): fc.Arbitrary<unknown> {
  if (depth > MAX_DEPTH) {
    throw new UnsupportedSchemaError(path, 'schema nests deeper than 8 levels (recursive $ref?)');
  }
  if (schema === true) return fc.jsonValue();
  if (schema === false) throw new UnsupportedSchemaError(path, 'schema `false` matches nothing');
  const s = schema;

  if (typeof s.$ref === 'string') {
    return build(resolveRef(s.$ref, root, path), root, path, depth + 1);
  }
  if ('const' in s) return fc.constant(s.const);
  if (Array.isArray(s.enum)) {
    if (s.enum.length === 0) throw new UnsupportedSchemaError(path, 'empty enum');
    return fc.constantFrom(...(s.enum as unknown[]));
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const options = s[key];
    if (Array.isArray(options) && options.length > 0) {
      return fc.oneof(...options.map(o => build(o as JsonSchema, root, path, depth + 1)));
    }
  }
  if (Array.isArray(s.allOf)) {
    if (s.allOf.length === 1) return build(s.allOf[0] as JsonSchema, root, path, depth + 1);
    throw new UnsupportedSchemaError(path, 'allOf with more than one schema');
  }
  if (s.not !== undefined) throw new UnsupportedSchemaError(path, '`not` is not supported');

  let type = s.type;
  if (type === undefined) {
    if (s.properties !== undefined) type = 'object';
    else if (s.items !== undefined || s.prefixItems !== undefined) type = 'array';
    else if (Object.keys(s).every(k => k.startsWith('$') || k === 'description' || k === 'title'))
      return fc.jsonValue();
    else throw new UnsupportedSchemaError(path, `cannot tell the type of ${preview(s)}`);
  }
  if (Array.isArray(type)) {
    return fc.oneof(...type.map(t => buildTyped(String(t), s, root, path, depth)));
  }
  return buildTyped(String(type), s, root, path, depth);
}

type SchemaObject = { [key: string]: unknown };

function buildTyped(
  type: string,
  s: SchemaObject,
  root: JsonSchema,
  path: string,
  depth: number
): fc.Arbitrary<unknown> {
  switch (type) {
    case 'null':
      return fc.constant(null);
    case 'boolean':
      return fc.boolean();
    case 'integer':
      return integerArbitrary(s, path);
    case 'number':
      return numberArbitrary(s);
    case 'string':
      return stringArbitrary(s, path);
    case 'array':
      return arrayArbitrary(s, root, path, depth);
    case 'object':
      return objectArbitrary(s, root, path, depth);
    default:
      throw new UnsupportedSchemaError(path, `unsupported type '${type}'`);
  }
}

function integerArbitrary(s: SchemaObject, path: string): fc.Arbitrary<number> {
  let min = num(s.minimum) ?? INT32_MIN;
  let max = num(s.maximum) ?? INT32_MAX;
  const exMin = num(s.exclusiveMinimum);
  const exMax = num(s.exclusiveMaximum);
  if (exMin !== undefined) min = Math.max(min, Math.floor(exMin) + 1);
  if (exMax !== undefined) max = Math.min(max, Math.ceil(exMax) - 1);
  // Generated integers stay within 32 bits; that is plenty to find bugs
  min = Math.ceil(Math.max(min, INT32_MIN));
  max = Math.floor(Math.min(max, INT32_MAX));
  if (min > max) throw new UnsupportedSchemaError(path, `no integer in [${min}, ${max}]`);
  const step = num(s.multipleOf);
  if (step === undefined || !Number.isInteger(step) || step <= 0) {
    return fc.integer({ min, max });
  }
  const lo = Math.ceil(min / step);
  const hi = Math.floor(max / step);
  if (lo > hi) throw new UnsupportedSchemaError(path, `no multiple of ${step} in range`);
  return fc.integer({ min: lo, max: hi }).map(n => n * step);
}

function numberArbitrary(s: SchemaObject): fc.Arbitrary<number> {
  const exclusiveMin = num(s.minimum) === undefined && num(s.exclusiveMinimum) !== undefined;
  const exclusiveMax = num(s.maximum) === undefined && num(s.exclusiveMaximum) !== undefined;
  return fc.double({
    min: num(s.minimum) ?? num(s.exclusiveMinimum),
    max: num(s.maximum) ?? num(s.exclusiveMaximum),
    minExcluded: exclusiveMin,
    maxExcluded: exclusiveMax,
    noNaN: true,
    noDefaultInfinity: true
  });
}

function arrayArbitrary(
  s: SchemaObject,
  root: JsonSchema,
  path: string,
  depth: number
): fc.Arbitrary<unknown[]> {
  if (Array.isArray(s.prefixItems)) {
    const items = s.prefixItems.map((item, i) =>
      build(item as JsonSchema, root, `${path}[${i}]`, depth + 1)
    );
    return fc.tuple(...items);
  }
  const minLength = num(s.minItems) ?? 0;
  const maxLength = num(s.maxItems) ?? Math.max(minLength, 10);
  const item =
    s.items === undefined
      ? fc.jsonValue()
      : build(s.items as JsonSchema, root, `${path}[]`, depth + 1);
  return fc.array(item, { minLength, maxLength });
}

function objectArbitrary(
  s: SchemaObject,
  root: JsonSchema,
  path: string,
  depth: number
): fc.Arbitrary<unknown> {
  const properties = (s.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
  const model: Record<string, fc.Arbitrary<unknown>> = {};
  for (const [key, value] of Object.entries(properties)) {
    model[key] = build(value, root, path === '' ? key : `${path}.${key}`, depth + 1);
  }
  for (const key of required) {
    if (!(key in model)) model[key] = fc.jsonValue();
  }
  return fc.record(model, { requiredKeys: [...required] });
}

function stringArbitrary(s: SchemaObject, path: string): fc.Arbitrary<string> {
  const minLength = num(s.minLength) ?? 0;
  const maxLength = num(s.maxLength);
  const fitsLength = (v: string): boolean =>
    v.length >= minLength && (maxLength === undefined || v.length <= maxLength);
  // A pattern is the most precise description (zod adds one to most formats)
  if (typeof s.pattern === 'string') {
    let regex: RegExp;
    try {
      regex = new RegExp(s.pattern);
    } catch {
      throw new UnsupportedSchemaError(path, `pattern ${s.pattern} is not a JavaScript regex`);
    }
    return fc.stringMatching(regex).filter(fitsLength);
  }
  switch (s.format) {
    case 'email':
      // Plain addresses every validator accepts (fc.emailAddress() covers RFC corners zod rejects)
      return fc.stringMatching(/^[a-z0-9]{1,10}@[a-z0-9]{1,10}\.[a-z]{2,4}$/).filter(fitsLength);
    case 'uuid':
      return fc.uuid();
    case 'date-time':
      return fc
        .date({
          min: new Date('1970-01-01T00:00:00Z'),
          max: new Date('2100-01-01T00:00:00Z'),
          noInvalidDate: true
        })
        .map(d => d.toISOString());
    case 'date':
      return fc
        .date({
          min: new Date('1970-01-01T00:00:00Z'),
          max: new Date('2100-01-01T00:00:00Z'),
          noInvalidDate: true
        })
        .map(d => d.toISOString().slice(0, 10));
    case 'uri':
    case 'url':
      return fc.webUrl();
  }
  // Mix in strings that commonly break handlers (blank, padded, markup, non-ASCII)
  // (both UTF-16 and code-point lengths must fit: validators count either)
  const inRange = (n: number): boolean =>
    n >= minLength && (maxLength === undefined || n <= maxLength);
  const edges = EDGE_STRINGS.filter(v => inRange(v.length) && inRange([...v].length));
  const any = fc.string({ minLength, maxLength });
  if (edges.length === 0) return any;
  return fc.oneof(
    { arbitrary: any, weight: 3 },
    { arbitrary: fc.constantFrom(...edges), weight: 1 }
  );
}

const EDGE_STRINGS = [
  '',
  ' ',
  '  ',
  ' a',
  'a ',
  '\t',
  '\n',
  'a b',
  '<b>&"\'',
  'é',
  '😀',
  '0',
  '-1',
  '1.5',
  '11',
  '999',
  'NaN'
];

function resolveRef(ref: string, root: JsonSchema, path: string): JsonSchema {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) throw new UnsupportedSchemaError(path, `non-local $ref ${ref}`);
  let node: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
  }
  if (node === undefined) throw new UnsupportedSchemaError(path, `unresolved $ref ${ref}`);
  return node as JsonSchema;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function preview(value: unknown): string {
  const json = JSON.stringify(value);
  return json.length > 120 ? `${json.slice(0, 120)}…` : json;
}
