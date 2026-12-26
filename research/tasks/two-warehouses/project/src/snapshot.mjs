import { StockError } from "./errors.mjs";
import { readText, writeText } from "./files.mjs";
import { messages } from "./messages.mjs";

const NAME = "stock.json";
const FORMAT = 1;

export function readSnapshot() {
  const text = readText(NAME);
  if (text === null) return { format: FORMAT, seq: 0, items: {}, refs: {} };
  const snapshot = JSON.parse(text);
  if (snapshot.format !== FORMAT) throw new StockError(messages.newerFormat);
  return snapshot;
}

export const writeSnapshot = (snapshot) => writeText(NAME, `${JSON.stringify(snapshot, null, 2)}\n`);
