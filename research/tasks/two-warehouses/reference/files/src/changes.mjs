import { StockError } from "./errors.mjs";
import { itemOf, toQuantity } from "./items.mjs";
import { digest, load, record, totalOf } from "./ledger.mjs";
import { messages } from "./messages.mjs";
import { checkPlace } from "./places.mjs";
import { MAIN } from "./snapshot.mjs";

const deltas = {
  receive: (now, qty) => qty,
  ship: (now, qty) => -qty,
  count: (now, qty) => qty - now,
};

/** 수량을 바꾸는 변경 하나를 적는다. 같은 번호로 다시 오면 적지 않는다. */
export function applyOnce(state, change, movesFor) {
  const { ref, sku } = change;
  const item = itemOf(state, sku);
  if (Object.hasOwn(state.refs, ref)) {
    if (state.refs[ref] !== digest(change)) throw new StockError(messages.refTaken(ref));
    return { ref, sku, qty: totalOf(item), already: true };
  }
  const nowAt = (place) => item.places[place] ?? 0;
  const moves = movesFor(nowAt);
  for (const { place, delta } of moves) {
    if (nowAt(place) + delta < 0) throw new StockError(messages.notEnough(sku, place, nowAt(place)));
  }
  record(state, { ...change, moves });
  return { ref, sku, qty: totalOf(item), already: false };
}

function positive(value) {
  const qty = toQuantity(value);
  if (qty === 0) throw new StockError(messages.badQuantity(value));
  return qty;
}

export function change(type, sku, value, ref, at = MAIN) {
  if (!ref) throw new StockError(messages.needRef);
  const qty = type === "count" ? toQuantity(value) : positive(value);
  const state = load();
  const place = checkPlace(state, at);
  return applyOnce(state, { type, ref, sku, qty, place }, (nowAt) => [{ place, delta: deltas[type](nowAt(place), qty) }]);
}

/** 옮기기는 일지 한 줄이라, 꺼져도 한쪽만 바뀌는 일이 없다. */
export function transfer(sku, value, { ref, from, to }) {
  if (!ref) throw new StockError(messages.needRef);
  const qty = positive(value);
  const state = load();
  checkPlace(state, from);
  checkPlace(state, to);
  if (from === to) throw new StockError(messages.samePlace);
  return applyOnce(state, { type: "transfer", ref, sku, qty, from, to }, () => [{ place: from, delta: -qty }, { place: to, delta: qty }]);
}
