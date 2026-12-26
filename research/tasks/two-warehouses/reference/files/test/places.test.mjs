import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { StockError } from "../src/errors.mjs";
import { freshData, stock } from "./helpers.mjs";

const places = (sku) => stock("show", sku).places;

test("창고별로 적고 옮긴다", (t) => {
  freshData(t);
  stock("item", "A-1", "머그잔", "--min", "9");
  stock("warehouse", "별관");
  stock("receive", "A-1", "10", "--ref", "R1");
  const move = ["transfer", "A-1", "4", "--from", "본점", "--to", "별관", "--ref", "T1"];
  assert.equal(stock(...move).qty, 10);
  assert.throws(() => stock("ship", "A-1", "7", "--ref", "S1"), StockError);
  stock("ship", "A-1", "6", "--ref", "S1");
  assert.equal(stock(...move).already, true);
  assert.deepEqual(places("A-1"), { 본점: 0, 별관: 4 });
  assert.throws(() => stock("ship", "A-1", "6", "--ref", "S1", "--at", "별관"), StockError);
  assert.deepEqual(stock("report", "2026-12"), [{ sku: "A-1", in: 10, out: 6, adjust: 0 }]);
  stock("undo", "T1");
  assert.deepEqual(places("A-1"), { 본점: 4, 별관: 0 });
  assert.deepEqual(stock("report", "2026-12"), [{ sku: "A-1", in: 10, out: 6, adjust: 0 }]);
});

test("옛 장부를 이어 쓰고, 바꾸기 전 파일을 남긴다", (t) => {
  const dir = freshData(t);
  const old = JSON.stringify({ format: 1, seq: 2, items: { "A-1": { name: "머그잔", min: 0, qty: 10 } }, refs: { R1: "receive A-1 10" } });
  const file = join(dir, "stock.json");
  writeFileSync(file, old);
  writeFileSync(join(dir, "journal.jsonl"), `${JSON.stringify({ seq: 3, at: "2026-12-01T10:00:00", type: "ship", ref: "S1", sku: "A-1", qty: 3, delta: -3 })}\n`);
  assert.deepEqual(places("A-1"), { 본점: 7 });
  assert.equal(readFileSync(file, "utf8"), old);
  assert.equal(stock("receive", "A-1", "10", "--ref", "R1", "--at", "본점").already, true);
  assert.equal(stock("undo", "S1").qty, 10);
  assert.equal(readFileSync(`${file}.v1.bak`, "utf8"), old);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).format, 2);
  assert.equal(existsSync(join(dir, "stock.json.tmp")), false);
});
