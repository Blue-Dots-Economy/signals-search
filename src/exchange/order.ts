/**
 * Rows reordered so this exchange's own records come before copies, each
 * group keeping its order: how `own_first` holds after a rerank.
 */
export function ownFirst<T extends { item_network: string }>(rows: T[], localNetworks: string[]): T[] {
  const local = new Set(localNetworks);
  return [...rows.filter((r) => local.has(r.item_network)), ...rows.filter((r) => !local.has(r.item_network))];
}
