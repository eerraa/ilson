import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const program = fileURLToPath(new URL("../release/quote.mjs", import.meta.url));

export function quote(...args) {
  const r = spawnSync(process.execPath, [program, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

export function quoteFile(t, value) {
  const dir = mkdtempSync(join(tmpdir(), "quote-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "quote.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

export const base = {
  number: "Q-1",
  customer: "가온상사",
  items: [{ name: "책상", price: 100000, count: 1 }],
};
