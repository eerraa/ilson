import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { at } from "./paths.mjs";

export const manifestFile = at("release", "manifest.json");

/** manifest.json을 뺀 완성본 파일의 해시 */
export function hashes() {
  const names = readdirSync(at("release"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/").slice(at("release").length + 1))
    .filter((name) => name !== "manifest.json")
    .sort();
  return Object.fromEntries(names.map((name) => [name, createHash("sha256").update(readFileSync(at("release", name))).digest("hex")]));
}
