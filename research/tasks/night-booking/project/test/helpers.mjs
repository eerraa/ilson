import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.mjs";

export function freshData(t) {
  const dir = mkdtempSync(join(tmpdir(), "rooms-test-"));
  process.env.ROOMS_DATA = dir;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const rooms = (...args) => JSON.parse(main([...args, "--json"]));
