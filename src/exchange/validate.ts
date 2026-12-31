import type { ItemSchema } from '../config/vectorize_fields.js';
import { IDENTITY_KEYS } from './shareable.js';

type Prop = Record<string, unknown>;

/**
 * Result of checking a copied record's public `item_state` against the item
 * schema it is stored under (R1.9 R9-4, G9).
 *  - `state`: the state to store.
 *  - `invalid`: problems that make the record unstorable, as `<path>: <reason>`.
 */
export type SchemaCheck = { state: Record<string, unknown>; invalid: string[] };

/** A value shaped like a Signals-DPG mask (`R***`, `987***`, `r***@x.y`,
 *  `***`, `XXXX-XX-XX`, `https://***`, `XXXXXXXX1234`). A field private at the
 *  source but public at the target arrives as its mask and is kept as it is
 *  (G9, product owner 2026-12-14): privacy at the source never blocks sharing. */
export function isMaskShaped(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.includes('***') || value === 'XXXX-XX-XX' || /^X{4,}\d{0,4}$/.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    case 'null': return value === null;
    default: return true; // an unknown type keyword is not enforced
  }
}

function requiredOf(schema: Prop): string[] {
  return Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [];
}

function propsOf(schema: Prop): Record<string, Prop> {
  return isPlainObject(schema.properties) ? (schema.properties as Record<string, Prop>) : {};
}

/** Type, enum, array items and nested properties of one value. */
function checkValue(value: unknown, prop: Prop, path: string, out: string[]): void {
  const declared = prop.type;
  const types = typeof declared === 'string' ? [declared] : Array.isArray(declared) ? declared.filter((t): t is string => typeof t === 'string') : [];
  if (types.length > 0 && !types.some((t) => typeMatches(value, t))) {
    out.push(`${path}: not ${types.join(' or ')}`);
    return;
  }
  if (Array.isArray(prop.enum) && !prop.enum.some((e) => e === value)) {
    out.push(`${path}: not an allowed value`);
    return;
  }
  if (Array.isArray(value) && isPlainObject(prop.items)) {
    value.forEach((element, i) => checkValue(element, prop.items as Prop, `${path}[${i}]`, out));
  }
  if (isPlainObject(value) && isPlainObject(prop.properties)) {
    checkObject(value, prop, path, out);
  }
}

/** Declared properties of a nested object, and its required public ones. */
function checkObject(value: Record<string, unknown>, schema: Prop, path: string, out: string[]): void {
  const props = propsOf(schema);
  for (const [key, child] of Object.entries(value)) {
    const prop = props[key];
    if (!prop || prop.private === true || child === null) continue;
    checkValue(child, prop, `${path}.${key}`, out);
  }
  for (const key of requiredOf(schema)) {
    if (props[key]?.private === true) continue;
    if (value[key] === undefined || value[key] === null) out.push(`${path}.${key}: required`);
  }
}

/**
 * Checks a record's public `item_state` (already through `publicState`)
 * against the target item schema. Private fields hold masks (R1.6) and are not
 * type-checked; a required private field or identity key (IDENTITY_KEYS) may
 * be absent, since neither leaves its exchange. A required public field must be present. A
 * mask-shaped value in a public field is the source's mask of a field private
 * there: it is kept as it is, without type or enum checks, and counts as
 * present (G9). `null` on an optional field is kept as absent.
 * Undeclared keys never reach here (publicState drops them). Without a schema
 * nothing is checked.
 */
export function checkAgainstSchema(state: Record<string, unknown>, schema: ItemSchema | undefined): SchemaCheck {
  if (!schema?.properties) return { state, invalid: [] };
  const props = schema.properties as Record<string, Prop>;
  const out: Record<string, unknown> = {};
  const invalid: string[] = [];

  for (const [key, value] of Object.entries(state)) {
    const prop = props[key];
    if (!prop) continue;
    if (prop.private === true) {
      out[key] = value;
      continue;
    }
    if (isMaskShaped(value)) {
      // G9: private at the source, public here; the mask is shown as it is.
      out[key] = value;
      continue;
    }
    if (value === null) {
      out[key] = value;
      continue;
    }
    checkValue(value, prop, key, invalid);
    out[key] = value;
  }

  for (const key of requiredOf(schema as Prop)) {
    // Identity keys never leave their exchange (publicState), public or not.
    if (props[key]?.private === true || IDENTITY_KEYS.has(key)) continue;
    if (out[key] === undefined || out[key] === null) invalid.push(`${key}: required`);
  }
  return { state: out, invalid };
}
