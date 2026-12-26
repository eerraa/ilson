import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const file = () => process.env.CONTACTS_FILE ?? "contacts.json";

export const load = () => (existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : { last: 0, contacts: [] });

export function save(book) {
  writeFileSync(`${file()}.tmp`, `${JSON.stringify(book, null, 2)}\n`);
  renameSync(`${file()}.tmp`, file());
}
