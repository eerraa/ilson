import { StockError } from "./errors.mjs";
import { readClosed, readJournal } from "./journal.mjs";
import { messages } from "./messages.mjs";

export function checkMonth(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? "")) throw new StockError(messages.badMonth(month));
}

export function report(month) {
  checkMonth(month);
  const rows = new Map();
  for (const entry of [...readClosed(month), ...readJournal()]) {
    if (entry.type === "item" || !entry.at.startsWith(month)) continue;
    if (!rows.has(entry.sku)) rows.set(entry.sku, { sku: entry.sku, in: 0, out: 0, adjust: 0 });
    const row = rows.get(entry.sku);
    const kind = entry.of ?? entry.type;
    if (kind === "receive") row.in += entry.delta;
    else if (kind === "ship") row.out -= entry.delta;
    else row.adjust += entry.delta;
  }
  return [...rows.values()].sort((a, b) => (a.sku < b.sku ? -1 : 1));
}
