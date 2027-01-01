import { StockError } from "./errors.mjs";
import { exists, readText, writeText } from "./files.mjs";
import { messages } from "./messages.mjs";

const NAME = "stock.json";
const FORMAT = 2;

/** 창고를 적지 않은 변경과 창고를 나누기 전 장부의 창고 */
export const MAIN = "본점";

function fromFormat1({ seq, items, refs }) {
  const split = Object.entries(items).map(([sku, { name, min, qty }]) => [sku, { name, min, places: { [MAIN]: qty } }]);
  return { format: FORMAT, seq, places: [MAIN], items: Object.fromEntries(split), refs };
}

/** 옛 형식이면 메모리에서만 바꾼다. 파일은 다음 변경 때 바뀐다. */
export function readSnapshot() {
  const text = readText(NAME);
  if (text === null) return { format: FORMAT, seq: 0, places: [MAIN], items: {}, refs: {} };
  const snapshot = JSON.parse(text);
  if (snapshot.format === 1) return fromFormat1(snapshot);
  if (snapshot.format !== FORMAT) throw new StockError(messages.newerFormat);
  return snapshot;
}

function keepOld() {
  const text = readText(NAME);
  const format = text === null ? FORMAT : JSON.parse(text).format;
  const copy = `${NAME}.v${format}.bak`;
  if (format !== FORMAT && !exists(copy)) writeText(copy, text);
}

export function writeSnapshot(snapshot) {
  keepOld();
  writeText(NAME, `${JSON.stringify(snapshot, null, 2)}\n`);
}
