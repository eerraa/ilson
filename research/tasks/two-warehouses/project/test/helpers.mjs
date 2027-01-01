import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.mjs";

export function freshData(t) {
  const dir = mkdtempSync(join(tmpdir(), "stock-test-"));
  process.env.STOCK_DATA = dir;
  process.env.STOCK_NOW = "2026-12-10T10:00:00";
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const stock = (...args) => JSON.parse(main([...args, "--json"]));
export const qty = (sku) => stock("show", sku).qty;
