import assert from "node:assert/strict";
import { test } from "node:test";
import { base, quote, quoteFile } from "./helpers.mjs";

const mixed = {
  ...base,
  number: "Q-2",
  items: [{ name: "책장", price: 70000, count: 1 }, { name: "도서", price: 30000, count: 1, taxFree: true }],
  shipping: 3333,
};

test("배송비를 과세와 면세로 나눠 부가세를 매긴다", (t) => {
  assert.match(quote("render", quoteFile(t, mixed)).out, /부가세: 7,233원\n합계: 110,566원/);
});

test("여러 견적을 더한다", (t) => {
  const r = quote("summary", quoteFile(t, base), quoteFile(t, mixed), "--json");
  assert.deepEqual(JSON.parse(r.out), {
    quotes: [{ number: "Q-1", supply: 100000, vat: 10000, total: 110000 }, { number: "Q-2", supply: 103333, vat: 7233, total: 110566 }],
    supply: 203333, vat: 17233, total: 220566,
  });
});

test("잘못된 항목을 모두 알려 준다", (t) => {
  const r = quote("render", quoteFile(t, { ...base, items: [{ name: "책상", price: -1, count: 1.5 }], shipping: "무료" }));
  assert.equal(r.code, 2);
  assert.match(r.err, /items\[0\]\.price[^]*items\[0\]\.count[^]*shipping/);
});
