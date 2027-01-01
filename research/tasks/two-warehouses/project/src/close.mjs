import { StockError } from "./errors.mjs";
import { closeJournal, isClosed, readJournal } from "./journal.mjs";
import { load } from "./ledger.mjs";
import { messages } from "./messages.mjs";
import { checkMonth } from "./report.mjs";
import { writeSnapshot } from "./snapshot.mjs";

/** 일지를 치우기 전에 stock.json이 일지를 모두 반영하게 한다. */
export function close(month) {
  checkMonth(month);
  if (isClosed(month)) throw new StockError(messages.alreadyClosed(month));
  if (readJournal().some((entry) => entry.at.slice(0, 7) > month)) throw new StockError(messages.laterEntries(month));
  writeSnapshot(load());
  closeJournal(month);
  return { month };
}
