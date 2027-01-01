import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { InputError, readQuote } from "./input.mjs";
import { render } from "./render.mjs";
import { printSummary, summarize } from "./summary.mjs";

const VERSION = "__VERSION__";

function load(path) {
  try {
    return readQuote(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof InputError) throw new InputError(`${path}\n${error.message}`);
    throw new InputError(`${path}: 읽을 수 없습니다. ${error.message}`);
  }
}

function main(argv) {
  const { values, positionals: [command, ...paths] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      format: { type: "string", default: "txt" },
      lang: { type: "string", default: "ko" },
      json: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.version) return `${VERSION}\n`;
  if (command === "render" && paths.length === 1) return render(load(paths[0]), values);
  if (command === "summary" && paths.length) {
    const summary = summarize(paths.map(load));
    return values.json ? `${JSON.stringify(summary)}\n` : printSummary(summary);
  }
  throw new InputError("쓰는 법: render <견적 파일> [--format txt|html|csv|short] [--lang ko|en] 또는 summary <견적 파일>...");
}

try {
  process.stdout.write(main(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
