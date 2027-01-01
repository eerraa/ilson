import { readFileSync } from "node:fs";

// 완성본에서는 quote.mjs 옆에 templates.json과 locales.json이 있다.
const load = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

export const templates = () => load("./templates.json");
export function messages(lang) {
  const all = load("./locales.json");
  return Object.hasOwn(all, lang) ? all[lang] : null;
}
