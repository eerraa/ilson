import { itemOf } from "./items.mjs";
import { readJournal } from "./journal.mjs";
import { load } from "./ledger.mjs";

const row = (sku, { name, min, qty }) => ({ sku, name, min, qty });

export function list() {
  const { items } = load();
  return Object.keys(items).sort().map((sku) => row(sku, items[sku]));
}

export const low = () => list().filter(({ qty, min }) => qty < min);

export function show(sku) {
  const item = itemOf(load(), sku);
  const history = readJournal().filter((entry) => entry.sku === sku && entry.type !== "item");
  return { ...row(sku, item), history: history.map(({ at, type, ref, delta }) => ({ at, type, ref, delta })) };
}
