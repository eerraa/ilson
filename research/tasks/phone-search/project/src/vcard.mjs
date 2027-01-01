import { all } from "./book.mjs";

const escape = (text) => text.replace(/[\\;,]/g, (c) => `\\${c}`).replaceAll("\n", "\\n");

export function vcards() {
  return all().map(({ name, company, phones, memo }) => [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${escape(name)}`,
    `N:${escape(name)};;;;`,
    ...(company ? [`ORG:${escape(company)}`] : []),
    ...phones.map((phone) => `TEL:${phone}`),
    ...(memo ? [`NOTE:${escape(memo)}`] : []),
    "END:VCARD",
    "",
  ].join("\r\n")).join("");
}
