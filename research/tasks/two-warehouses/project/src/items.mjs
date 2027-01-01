import { StockError } from "./errors.mjs";
import { load, record } from "./ledger.mjs";
import { messages } from "./messages.mjs";

export function toQuantity(value) {
  if (!/^\d{1,9}$/.test(value ?? "")) throw new StockError(messages.badQuantity(value));
  return Number(value);
}

export function saveItem(sku, name, min = "0") {
  if (!sku || !name) throw new StockError(messages.needName);
  const change = { type: "item", sku, name, min: toQuantity(min) };
  const state = load();
  const item = state.items[sku];
  if (item?.name !== name || item.min !== change.min) record(state, change);
  return { sku, name, min: change.min };
}

export function itemOf(state, sku) {
  if (!Object.hasOwn(state.items, sku ?? "")) throw new StockError(messages.unknownItem(sku));
  return state.items[sku];
}
