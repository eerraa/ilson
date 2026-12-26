import { exists, readText, rename, writeText } from "./files.mjs";

const CURRENT = "journal.jsonl";
const closedName = (month) => `journal-${month}.jsonl`;

const parse = (text) => (text ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line));

export const readJournal = () => parse(readText(CURRENT));
export const appendJournal = (entry) => writeText(CURRENT, `${readText(CURRENT) ?? ""}${JSON.stringify(entry)}\n`);

export const isClosed = (month) => exists(closedName(month));
export const readClosed = (month) => parse(readText(closedName(month)));
export function closeJournal(month) {
  if (exists(CURRENT)) rename(CURRENT, closedName(month));
}
