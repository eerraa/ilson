import { csv } from "./csv.mjs";
import { messages, templates } from "./data.mjs";
import { InputError } from "./input.mjs";
import { comma } from "./money.mjs";
import { short } from "./short.mjs";
import { escapeHtml, fill } from "./template.mjs";
import { totalsOf } from "./totals.mjs";

export function render(quote, { format, lang }) {
  const words = messages(lang);
  if (!words) throw new InputError(`없는 언어입니다: ${lang}`);
  const totals = totalsOf(quote);
  if (format === "csv") return csv(quote, totals, words);
  if (format === "short") return short(quote, totals, words);
  if (format !== "txt" && format !== "html") throw new InputError(`없는 형식입니다: ${format}`);
  const data = {
    lang,
    number: quote.number,
    customer: quote.customer,
    memo: quote.memo,
    items: quote.items.map((item) => ({
      name: item.name,
      price: comma(item.price),
      count: item.count,
      amount: comma(item.price * item.count),
      taxFree: item.taxFree,
    })),
    goods: comma(totals.goods),
    shipping: totals.shipping ? comma(totals.shipping) : "",
    vat: comma(totals.vat),
    total: comma(totals.total),
  };
  return fill(templates()[`quote.${format}`], data, words, format === "html" ? escapeHtml : String);
}
