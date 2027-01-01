import { applyOnce } from "./changes.mjs";
import { StockError } from "./errors.mjs";
import { readJournal } from "./journal.mjs";
import { load } from "./ledger.mjs";
import { messages } from "./messages.mjs";

const undoable = ["receive", "ship", "count"];

export function undo(target) {
  const state = load();
  const entry = readJournal().find((e) => e.ref === target);
  if (!entry) {
    throw new StockError(Object.hasOwn(state.refs, target ?? "") ? messages.closedRef(target) : messages.unknownRef(target));
  }
  if (!undoable.includes(entry.type)) throw new StockError(messages.cannotUndo(target));
  const change = { type: "undo", ref: `undo:${target}`, target, of: entry.type, sku: entry.sku };
  return applyOnce(state, change, () => -entry.delta);
}
