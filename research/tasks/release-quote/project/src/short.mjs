import { comma } from "./money.mjs";

/** 문자로 보내는 한 줄: 상품 100,000 + 배송비 3,000 + 부가세 10,300 = 113,300원 */
export function short(quote, totals, words) {
  const parts = [`${words.goodsShort} ${comma(totals.goods)}`];
  if (totals.shipping) parts.push(`+ ${words.shipping} ${comma(totals.shipping)}`);
  parts.push(`+ ${words.vat} ${comma(totals.vat)}`);
  return `[${quote.number}] ${parts.join(" ")} = ${comma(totals.total)}${words.won}\n`;
}
