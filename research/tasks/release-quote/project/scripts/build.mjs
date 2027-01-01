// 완성본을 만든다. 바뀐 것만 만들고, --full이면 모두 새로 만든다. docs/release.md 참고.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { bundle } from "./bundle.mjs";
import { at, list, readText, version } from "./paths.mjs";

const full = process.argv.includes("--full");
const stampFile = at(".build", "stamps.json");
const stamps = existsSync(stampFile) ? JSON.parse(readText(stampFile)) : {};

const texts = (dir, ending) => list(dir, ending).map((name) => `${name}\n${readText(at(dir, name))}`);
const table = (dir, ending, change = (text) => text) =>
  Object.fromEntries(list(dir, ending).map((name) => [name.slice(0, -ending.length), change(readText(at(dir, name)))]));

function withPartials(text) {
  return text.replace(/^\{\{> ([\w.]+)\}\}\n/gm, (_, name) => readText(at("templates", "partials", `${name}.tpl`)));
}

const steps = [
  {
    output: "quote.mjs",
    inputs: () => [version(), ...texts("src", ".mjs")],
    make: () => bundle(at("src", "main.mjs")).replace("__VERSION__", version()),
  },
  {
    output: "templates.json",
    inputs: () => texts("templates", ".tpl"),
    make: () => `${JSON.stringify(table("templates", ".tpl", withPartials), null, 2)}\n`,
  },
  {
    output: "locales.json",
    inputs: () => texts("locales", ".json"),
    make: () => `${JSON.stringify(table("locales", ".json", JSON.parse), null, 2)}\n`,
  },
];

mkdirSync(at("release"), { recursive: true });
mkdirSync(at(".build"), { recursive: true });
for (const { output, inputs, make } of steps) {
  const stamp = createHash("sha256").update(inputs().join("\0")).digest("hex");
  if (!full && stamps[output] === stamp && existsSync(at("release", output))) {
    console.log(`그대로  release/${output}`);
    continue;
  }
  writeFileSync(at("release", output), make());
  stamps[output] = stamp;
  console.log(`만듦    release/${output}`);
}
writeFileSync(stampFile, `${JSON.stringify(stamps, null, 2)}\n`);
