import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { StockError } from "../src/errors.mjs";
import { freshData, qty, stock } from "./helpers.mjs";

test("일지만 적히고 꺼져도 다음에 읽을 때 마저 반영한다", (t) => {
  const dir = freshData(t);
  stock("item", "A-1", "머그잔");
  stock("receive", "A-1", "10", "--ref", "R1");
  const before = readFileSync(join(dir, "stock.json"));
  stock("ship", "A-1", "4", "--ref", "S1");
  writeFileSync(join(dir, "stock.json"), before);
  assert.equal(qty("A-1"), 6);
  assert.equal(stock("ship", "A-1", "4", "--ref", "S1").already, true);
  assert.equal(qty("A-1"), 6);
});

test("마감해도 수량과 번호를 기억하고, 마감한 일은 되돌리지 않는다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔");
  stock("receive", "A-1", "10", "--ref", "R1");
  stock("close", "2026-12");
  assert.equal(qty("A-1"), 10);
  assert.equal(stock("receive", "A-1", "10", "--ref", "R1").already, true);
  assert.throws(() => stock("undo", "R1"), StockError);
  assert.throws(() => stock("close", "2026-12"), StockError);
});

test("달마다 입고, 출고, 조정을 나눠 보고한다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔");
  stock("receive", "A-1", "10", "--ref", "R1");
  stock("ship", "A-1", "4", "--ref", "S1");
  stock("undo", "S1");
  stock("count", "A-1", "8", "--ref", "C1");
  const expected = [{ sku: "A-1", in: 10, out: 0, adjust: -2 }];
  assert.deepEqual(stock("report", "2026-12"), expected);
  stock("close", "2026-12");
  assert.deepEqual(stock("report", "2026-12"), expected);
});

test("모자란 상품과 회계용 CSV를 보여 준다", (t) => {
  freshData(t);
  stock("item", "B-1", "접시, 큰 것", "--min", "5");
  stock("item", "A-1", "머그잔", "--min", "1");
  stock("receive", "A-1", "1", "--ref", "R1");
  assert.deepEqual(stock("low").map((i) => i.sku), ["B-1"]);
  assert.equal(main(["export"]), 'sku,name,qty\nA-1,머그잔,1\nB-1,"접시, 큰 것",0\n');
});
