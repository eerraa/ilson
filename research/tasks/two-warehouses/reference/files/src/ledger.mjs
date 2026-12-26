import { now } from "./clock.mjs";
import { appendJournal, readJournal } from "./journal.mjs";
import { MAIN, readSnapshot, writeSnapshot } from "./snapshot.mjs";

/** 같은 번호로 다시 온 변경이 같은 변경인지 견주는 글. 본점은 창고를 나누기 전 번호와 견줄 수 있게 적지 않는다. */
export function digest({ type, sku, qty, target, place = MAIN, from, to }) {
  if (type === "undo") return `undo ${target}`;
  if (type === "transfer") return `transfer ${sku} ${qty} ${JSON.stringify([from, to])}`;
  return `${type} ${sku} ${qty}${place === MAIN ? "" : ` ${JSON.stringify(place)}`}`;
}

/** 일지 한 줄이 창고마다 더하고 빼는 수량. 창고가 없는 줄은 창고를 나누기 전 기록이라 본점이다. */
export function movesOf(entry) {
  return entry.moves ?? [{ place: entry.place ?? MAIN, delta: entry.delta }];
}

export const totalOf = (item) => Object.values(item.places).reduce((sum, qty) => sum + qty, 0);

function apply(state, entry) {
  if (entry.type === "item") {
    const { sku, name, min } = entry;
    state.items[sku] = { name, min, places: state.items[sku]?.places ?? {} };
  } else if (entry.type === "warehouse") {
    state.places.push(entry.place);
  } else {
    const { places } = state.items[entry.sku];
    for (const { place, delta } of movesOf(entry)) places[place] = (places[place] ?? 0) + delta;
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
