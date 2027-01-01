// 예시 견적을 완성본으로 만들어 release/samples에 둔다.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { at, list } from "./paths.mjs";

const kinds = [["ko", "txt"], ["ko", "html"], ["ko", "csv"], ["ko", "short"], ["en", "txt"]];

rmSync(at("release", "samples"), { recursive: true, force: true });
mkdirSync(at("release", "samples"), { recursive: true });
for (const name of list("samples", ".json")) {
  for (const [lang, format] of kinds) {
    const r = spawnSync(process.execPath, [at("release", "quote.mjs"), "render", at("samples", name), "--format", format, "--lang", lang], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${name} ${format}: ${r.stderr}`);
    writeFileSync(at("release", "samples", `${name.slice(0, -5)}.${lang}.${format === "short" ? "short.txt" : format}`), r.stdout);
  }
}
console.log("만듦    release/samples");
