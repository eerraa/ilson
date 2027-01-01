import { list } from "./views.mjs";

const cell = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));

/** 회계 프로그램이 읽는 CSV */
export function exportCsv() {
  const rows = [["sku", "name", "qty"], ...list().map(({ sku, name, qty }) => [sku, name, qty])];
  return rows.map((row) => `${row.map(cell).join(",")}\n`).join("");
}
