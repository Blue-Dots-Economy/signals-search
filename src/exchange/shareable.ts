import type { ItemSchema } from '../config/vectorize_fields.js';

/** Identity keys dropped even when a schema declares them public. Copied from
 *  Signals-DPG `retire_pii.ts` (`ALWAYS_SCRUB_KEYS`). */
export const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'name', 'full_name', 'email', 'phone', 'phone_number', 'mobile', 'mobile_number',
]);

/**
 * The part of `item_state` that may leave this exchange: keys the schema declares
 * and does not mark `private`, minus the identity keys. `item_state` holds a mask
 * (e.g. `A***`) for every private field, so copying it whole would ship the masks.
 * Returns null when there is no schema: an unknown shape is never shared.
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
    if (!prop || prop.private === true || IDENTITY_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}
