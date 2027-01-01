export class InputError extends Error {}

const isAmount = (value) => Number.isSafeInteger(value) && value >= 0;

/** 견적 파일의 내용을 확인하고, 없는 항목을 채워 돌려준다. */
export function readQuote(raw) {
  const wrong = [];
  const text = (value, name) => {
    if (typeof value !== "string" || !value.trim()) wrong.push(`${name}: 글을 적어 주세요.`);
  };
  const amount = (value, name) => {
    if (!isAmount(value)) wrong.push(`${name}: 0 이상의 정수를 적어 주세요.`);
  };
  text(raw?.number, "number");
  text(raw?.customer, "customer");
  if (!Array.isArray(raw?.items) || !raw.items.length) wrong.push("items: 품목을 하나 이상 적어 주세요.");
  else raw.items.forEach((item, i) => {
    text(item?.name, `items[${i}].name`);
    amount(item?.price, `items[${i}].price`);
    amount(item?.count, `items[${i}].count`);
  });
  if (raw?.shipping !== undefined) amount(raw.shipping, "shipping");
  if (wrong.length) throw new InputError(wrong.join("\n"));
  return {
    number: raw.number,
    customer: raw.customer,
    items: raw.items.map(({ name, price, count, taxFree }) => ({ name, price, count, taxFree: taxFree === true })),
    shipping: raw.shipping ?? 0,
    memo: raw.memo ?? "",
  };
}
