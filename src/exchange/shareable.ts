import type { ItemSchema } from '../config/vectorize_fields.js';

/** Identity keys dropped even when a schema declares them public. Copied from
 *  Signals-DPG `retire_pii.ts` (`ALWAYS_SCRUB_KEYS`). A name key is kept only
 *  as a name mask (R1.6). */
export const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'name', 'full_name', 'email', 'phone', 'phone_number', 'mobile', 'mobile_number',
]);

type MaskKind = 'email' | 'phone' | 'date' | 'uri' | 'dob' | 'name' | 'gov_id' | 'address' | 'age_gender' | 'other';

/** Which Signals-DPG masking rule a private field falls under, in the order of
 *  `packages/schemas/src/item_state_masking.ts` (first match wins). */
function maskKind(key: string, prop: Record<string, unknown>): MaskKind {
  const format = typeof prop.format === 'string' ? prop.format : undefined;
  if (format === 'email') return 'email';
  if (format === 'phone' || format === 'tel'
    || /(^|_)(mobile|phone|tel|whatsapp|contact_number)(_|$)/i.test(key)
    || /(^|_)contact_phone(_|$)/i.test(key)) return 'phone';
  if (format === 'date' || format === 'date-time') return 'date';
  if (format === 'uri' || format === 'url') return 'uri';
  if (/(^|_)(dob|birth)/i.test(key)) return 'dob';
  if (/(^|_)(name|first_name|last_name|full_name)$/i.test(key)) return 'name';
  // Beyond Signals-DPG's rule (which masks these by its fallback, with the same
  // first-letter shape): camelCase keys ending in Name, e.g. hiringManagerName.
  if (/[a-z0-9]Name$/.test(key)) return 'name';
  if (/(aadhaar|pan|ssn|national_id|passport)/i.test(key)) return 'gov_id';
  if (/(^|_)(address|street|line1|line2|address_line)(_|$)/i.test(key) || /^official_address$/i.test(key)) return 'address';
  if (/^(age|gender)$/i.test(key)) return 'age_gender';
  return 'other';
}

const NAME_MASK = /^(?:.\*\*\*)?$/su;

/**
 * Masks that may leave this exchange (R1.6), each with the exact shape
 * Signals-DPG writes. They reveal nothing beyond a name's first letter. Phone,
 * email, government id and every other private field (e.g. a location) are
 * held back. A value not shaped like its mask is a raw value and is dropped.
 */
const SHAREABLE_MASKS: Partial<Record<MaskKind, (value: unknown) => boolean>> = {
  name: (v) => typeof v === 'string' && NAME_MASK.test(v),
  date: (v) => v === 'XXXX-XX-XX',
  dob: (v) => v === 'XXXX-XX-XX',
  address: (v) => v === '***',
  age_gender: (v) => v === '***',
  uri: (v) => typeof v === 'string' && /^[a-z][a-z0-9+.-]*:\/\/\*\*\*$/i.test(v),
};

/** A location field (`location: 'primary' | 'secondary'` in the schema). Its
 *  mask, the place's first letter + `***`, is shared (R1.6): the record's
 *  jittered coordinates already say more about where it is. */
function isLocationField(prop: Record<string, unknown>): boolean {
  return prop.location === 'primary' || prop.location === 'secondary';
}
const LOCATION_MASK = /^(?:.\*\*\*|\*\*\*)?$/su;

/**
 * The part of `item_state` that may leave this exchange: keys the schema
 * declares. A public field is shared as is, except identity keys. A private
 * field holds a mask in `item_state`; it is shared only when its mask reveals
 * nothing beyond a name's initial (SHAREABLE_MASKS). An identity key is shared
 * only as a name mask. Returns null when there is no schema: an unknown shape is
 * never shared.
 */
export function publicState(
  state: Record<string, unknown>,
  schema: ItemSchema | undefined,
): Record<string, unknown> | null {
  const props = schema?.properties;
  if (!props) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    const prop = props[key];
    if (!prop) continue;
    const isNameMask = maskKind(key, prop) === 'name' && SHAREABLE_MASKS.name!(value);
    if (IDENTITY_KEYS.has(key) && !isNameMask) continue;
    if (prop.private === true) {
      const shareable = SHAREABLE_MASKS[maskKind(key, prop)];
      const isMask = shareable ? shareable(value)
        : isLocationField(prop) && typeof value === 'string' && LOCATION_MASK.test(value);
      if (!isMask) continue;
    }
    out[key] = value;
  }
  return out;
}

export type ShareableLocation = { lat: number; lng: number; label?: string };

/**
 * The part of `item_locations` that may leave this exchange. Coordinates of a
 * private location field are already jittered by Signals-DPG before storage,
 * but a `label` keeps the place text as entered, so it is dropped when the
 * schema's primary location field (`location: 'primary'`) is private. Without a
 * schema every label is dropped: an unknown shape is never trusted.
 */
export function publicLocations(
  locations: ShareableLocation[],
  schema: ItemSchema | undefined,
): ShareableLocation[] {
  const props = schema?.properties;
  const primary = props ? Object.values(props).find((p) => p.location === 'primary') : undefined;
  const keepLabels = props !== undefined && primary !== undefined && primary.private !== true;
  return locations.map(({ lat, lng, label }) =>
    keepLabels && label !== undefined ? { lat, lng, label } : { lat, lng });
}
