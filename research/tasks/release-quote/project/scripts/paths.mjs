import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const at = (...parts) => join(root, ...parts);

/** 줄바꿈 방식이 달라도 완성본은 같게 한다. */
export const readText = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
export const list = (dir, ending) => readdirSync(at(dir)).filter((name) => name.endsWith(ending)).sort();
export const version = () => JSON.parse(readText(at("package.json"))).version;
