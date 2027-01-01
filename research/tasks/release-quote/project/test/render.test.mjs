import assert from "node:assert/strict";
import { test } from "node:test";
import { base, quote, quoteFile } from "./helpers.mjs";

test("글 견적서를 만든다", (t) => {
  const r = quote("render", quoteFile(t, { ...base, shipping: 3000, memo: "빠른 배송" }));
  assert.equal(r.out, [
    "견적서 Q-1", "가온상사 귀하", "", "- 책상: 100,000 x 1 = 100,000원", "",
    "상품 금액: 100,000원", "배송비: 3,000원", "부가세: 10,300원", "합계: 113,300원", "", "메모: 빠른 배송", "",
  ].join("\n"));
});

test("없는 항목은 줄째로 나오지 않는다", (t) => {
  const file = quoteFile(t, base);
  assert.doesNotMatch(quote("render", file).out, /배송비|메모/);
  assert.doesNotMatch(quote("render", file, "--format", "html").out, /배송비|메모/);
  assert.equal(quote("render", file, "--format", "short").out, "[Q-1] 상품 100,000 + 부가세 10,000 = 110,000원\n");
});

test("HTML에서는 특수 글자를 바꿔 적는다", (t) => {
  const r = quote("render", quoteFile(t, { ...base, customer: "A&B <주>" }), "--format", "html");
  assert.match(r.out, /A&amp;B &lt;주&gt; 귀하/);
});

test("CSV와 영어 견적서를 만든다", (t) => {
  const file = quoteFile(t, { ...base, shipping: 3000 });
  assert.equal(quote("render", file, "--format", "csv").out.split("\n")[3], "배송비,,,3000");
  assert.match(quote("render", file, "--lang", "en").out, /VAT: 10,300 KRW\nTotal: 113,300 KRW/);
});
