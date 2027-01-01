import assert from "node:assert/strict";
import { test } from "node:test";
import { StockError } from "../src/errors.mjs";
import { freshData, qty, stock } from "./helpers.mjs";

test("입고, 출고, 실사로 수량을 바꾼다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔", "--min", "5");
  assert.equal(stock("receive", "A-1", "10", "--ref", "R1").qty, 10);
  assert.equal(stock("ship", "A-1", "3", "--ref", "S1").qty, 7);
  assert.equal(stock("count", "A-1", "6", "--ref", "C1").qty, 6);
  assert.throws(() => stock("ship", "A-1", "7", "--ref", "S2"), StockError);
  assert.throws(() => stock("receive", "없음", "1", "--ref", "R2"), StockError);
  assert.equal(qty("A-1"), 6);
});

test("같은 번호는 한 번만 적는다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔");
  stock("receive", "A-1", "10", "--ref", "R1");
  stock("ship", "A-1", "10", "--ref", "S1");
  assert.deepEqual(stock("ship", "A-1", "10", "--ref", "S1"), { ref: "S1", sku: "A-1", qty: 0, already: true });
  assert.throws(() => stock("receive", "A-1", "11", "--ref", "R1"), StockError);
});

test("변경을 되돌린다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔");
  stock("receive", "A-1", "10", "--ref", "R1");
  stock("ship", "A-1", "4", "--ref", "S1");
  assert.throws(() => stock("undo", "R1"), StockError);
  assert.equal(stock("undo", "S1").qty, 10);
  assert.equal(stock("undo", "S1").already, true);
  assert.equal(stock("undo", "R1").qty, 0);
  assert.throws(() => stock("undo", "R9"), StockError);
});
