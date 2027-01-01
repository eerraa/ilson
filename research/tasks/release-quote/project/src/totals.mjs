import { share } from "./money.mjs";

const sum = (items) => items.reduce((total, item) => total + item.price * item.count, 0);

/** 계산 규칙은 docs/money.md */
export function totalsOf({ items, shipping }) {
  const goods = sum(items);
  const taxed = sum(items.filter((item) => !item.taxFree));
  // 상품 금액이 0원이면 나눌 비율이 없어서 배송비를 모두 과세로 본다.
  const taxedShipping = goods === 0 ? shipping : share(shipping, taxed, goods);
  const vat = share(taxed + taxedShipping, 10, 100);
  return { goods, shipping, vat, total: goods + shipping + vat };
}
