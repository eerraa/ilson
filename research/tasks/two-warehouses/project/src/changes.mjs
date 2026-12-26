import { StockError } from "./errors.mjs";
import { itemOf, toQuantity } from "./items.mjs";
import { digest, load, record } from "./ledger.mjs";
import { messages } from "./messages.mjs";

const deltas = {
  receive: (now, qty) => qty,
  ship: (now, qty) => -qty,
  count: (now, qty) => qty - now,
};

/** 수량을 바꾸는 변경 하나를 적는다. 같은 번호로 다시 오면 적지 않는다. */
export function applyOnce(state, change, deltaOf) {
  const { ref, sku } = change;
  const item = itemOf(state, sku);
  if (Object.hasOwn(state.refs, ref)) {
    if (state.refs[ref] !== digest(change)) throw new StockError(messages.refTaken(ref));
    return { ref, sku, qty: item.qty, already: true };
  }
  const delta = deltaOf(item.qty);
  if (item.qty + delta < 0) throw new StockError(messages.notEnough(sku, item.qty));
  record(state, { ...change, delta });
  return { ref, sku, qty: item.qty, already: false };
}

export function change(type, sku, value, ref) {
  if (!ref) throw new StockError(messages.needRef);
  const qty = toQuantity(value);
  if (qty === 0 && type !== "count") throw new StockError(messages.badQuantity(value));
  return applyOnce(load(), { type, ref, sku, qty }, (now) => deltas[type](now, qty));
}
