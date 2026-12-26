import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.mjs";

export function sample(t) {
  const dir = mkdtempSync(join(tmpdir(), "contacts-test-"));
  process.env.CONTACTS_FILE = join(dir, "contacts.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  contacts("add", "김하늘", "--phone", "010-1234-5678", "--company", "가온상사");
  contacts("add", "Dana Kim", "--phone", "02) 345-6789", "--memo", "3팀 소개");
  contacts("add", "이바다", "--phone", "010-9876-5432", "--phone", "031-222-3333");
}

export const contacts = (...args) => JSON.parse(main([...args, "--json"]));
export const names = (...args) => contacts(...args).map((c) => c.name);
