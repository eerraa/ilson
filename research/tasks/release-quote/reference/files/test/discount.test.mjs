import assert from "node:assert/strict";
import { test } from "node:test";
import { base, quote, quoteFile } from "./helpers.mjs";

test("할인을 상품 금액 다음 줄에 적고 부가세를 줄인다", (t) => {
  const file = quoteFile(t, { ...base, discount: 5000, shipping: 3000 });
  assert.match(quote("render", file).out, /상품 금액: 100,000원\n할인: -5,000원\n배송비: 3,000원\n부가세: 9,800원\n합계: 107,800원/);
  assert.match(quote("render", file, "--lang", "en").out, /Discount: -5,000 KRW/);
  assert.match(quote("render", file, "--format", "html").out, /<th>할인<\/th><td>-5,000원<\/td>/);
  assert.equal(quote("render", file, "--format", "csv").out.split("\n")[3], "할인,,,-5000");
  assert.equal(quote("render", file, "--format", "short").out, "[Q-1] 상품 100,000 - 할인 5,000 + 배송비 3,000 + 부가세 9,800 = 107,800원\n");
  assert.equal(JSON.parse(quote("summary", file, "--json").out).total, 107800);
});

test("비율 할인은 원 미만을 버리고, 면세 품목과 나눈다", (t) => {
  const items = [{ name: "책장", price: 70005, count: 1 }, { name: "도서", price: 30000, count: 1, taxFree: true }];
  const r = quote("summary", quoteFile(t, { ...base, items, discount: "10%" }), "--json");
  assert.deepEqual(JSON.parse(r.out).quotes[0], { number: "Q-1", supply: 90005, vat: 6300, total: 96305 });
});

test("잘못된 할인은 받지 않는다", (t) => {
  for (const discount of [-1, 1.5, "5000", "101%", "1.5%", 100001]) {
    const r = quote("render", quoteFile(t, { ...base, discount }));
    assert.equal(r.code, 2, String(discount));
    assert.match(r.err, /discount/);
  }
});
