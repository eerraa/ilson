const cell = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));

export function csv(quote, totals, words) {
  const rows = [
    [words.item, words.price, words.count, words.amount],
    ...quote.items.map((item) => [item.name, item.price, item.count, item.price * item.count]),
    [words.goods, "", "", totals.goods],
  ];
  if (totals.shipping) rows.push([words.shipping, "", "", totals.shipping]);
  rows.push([words.vat, "", "", totals.vat], [words.total, "", "", totals.total]);
  return rows.map((row) => `${row.map(cell).join(",")}\n`).join("");
}
