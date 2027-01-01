import { now } from "./clock.mjs";
import { appendJournal, readJournal } from "./journal.mjs";
import { readSnapshot, writeSnapshot } from "./snapshot.mjs";

/** 같은 번호로 다시 온 변경이 같은 변경인지 견주는 글 */
export function digest({ type, sku, qty, target }) {
  return type === "undo" ? `undo ${target}` : `${type} ${sku} ${qty}`;
}

function apply(state, entry) {
  if (entry.type === "item") {
    const { sku, name, min } = entry;
    state.items[sku] = { name, min, qty: state.items[sku]?.qty ?? 0 };
  } else {
    state.items[entry.sku].qty += entry.delta;
    state.refs[entry.ref] = digest(entry);
  }
  state.seq = entry.seq;
}

/** stock.json에 아직 반영하지 않은 일지까지 더한 지금 상태 */
export function load() {
  const state = readSnapshot();
  for (const entry of readJournal()) if (entry.seq > state.seq) apply(state, entry);
  return state;
}

export function record(state, change) {
  const entry = { seq: state.seq + 1, at: now(), ...change };
  appendJournal(entry);
  apply(state, entry);
  writeSnapshot(state);
}
