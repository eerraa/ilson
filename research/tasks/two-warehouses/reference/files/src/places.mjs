import { StockError } from "./errors.mjs";
import { load, record } from "./ledger.mjs";
import { messages } from "./messages.mjs";

export function checkPlace(state, name) {
  if (!state.places.includes(name)) throw new StockError(messages.unknownPlace(name));
  return name;
}

/** 이미 있는 창고면 장부를 바꾸지 않는다. */
export function savePlace(name) {
  if (!name?.trim()) throw new StockError(messages.needPlace);
  const state = load();
  if (!state.places.includes(name)) record(state, { type: "warehouse", place: name });
  return { name };
}
