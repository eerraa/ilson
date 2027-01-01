import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const at = (name) => join(process.env.STOCK_DATA ?? "data", name);

export const exists = (name) => existsSync(at(name));
export const readText = (name) => (exists(name) ? readFileSync(at(name), "utf8") : null);

/** 임시 파일에 쓰고 이름을 바꾼다. 도중에 꺼지면 앞의 내용이 그대로 남는다. */
export function writeText(name, text) {
  mkdirSync(at("."), { recursive: true });
  writeFileSync(at(`${name}.tmp`), text);
  renameSync(at(`${name}.tmp`), at(name));
}

export const rename = (from, to) => renameSync(at(from), at(to));
