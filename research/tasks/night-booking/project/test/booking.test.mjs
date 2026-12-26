import assert from "node:assert/strict";
import { test } from "node:test";
import { RuleError } from "../src/errors.mjs";
import { freshData, rooms } from "./helpers.mjs";

test("예약을 잡고 요금을 계산한다", (t) => {
  freshData(t);
  const b = rooms("book", "A", "김하늘", "2026-12-23", "14:00", "16:00");
  assert.equal(b.price, 24000);
  assert.equal(rooms("book", "A", "이바다", "2026-12-26", "14:00", "16:00").price, 32000);
});

test("심야와 긴 예약은 할인한다", (t) => {
  freshData(t);
  assert.equal(rooms("book", "B", "김하늘", "2026-12-23", "21:00", "24:00").price, 21600);
  assert.equal(rooms("book", "C", "이바다", "2026-12-23", "12:00", "16:00").price, 21600);
});

test("겹치는 예약은 받지 않고, 맞닿은 예약은 받는다", (t) => {
  freshData(t);
  rooms("book", "A", "김하늘", "2026-12-23", "14:00", "16:00");
  assert.throws(() => rooms("book", "A", "이바다", "2026-12-23", "15:30", "17:00"), RuleError);
  assert.ok(rooms("book", "A", "이바다", "2026-12-23", "16:00", "17:00").id);
  assert.ok(rooms("book", "B", "박산", "2026-12-23", "15:30", "17:00").id);
});

test("영업시간, 단위, 길이, 회원 한도를 지킨다", (t) => {
  freshData(t);
  assert.throws(() => rooms("book", "A", "김하늘", "2026-12-23", "09:00", "11:00"), RuleError);
  assert.throws(() => rooms("book", "A", "김하늘", "2026-12-23", "14:10", "15:00"), RuleError);
  assert.throws(() => rooms("book", "A", "김하늘", "2026-12-23", "14:00", "14:00"), RuleError);
  assert.throws(() => rooms("book", "A", "김하늘", "2026-12-23", "10:00", "19:00"), RuleError);
  rooms("book", "A", "김하늘", "2026-12-23", "10:00", "15:00");
  assert.throws(() => rooms("book", "B", "김하늘", "2026-12-23", "16:00", "17:30"), RuleError);
  assert.ok(rooms("book", "B", "김하늘", "2026-12-23", "16:00", "17:00").id);
});

test("다른 달로 옮기고 취소한다", (t) => {
  freshData(t);
  const { id } = rooms("book", "A", "김하늘", "2026-12-23", "14:00", "16:00");
  assert.equal(rooms("move", id, "2027-01-02", "14:00", "15:00").price, 16000);
  assert.equal(rooms("report", "2026-12").rooms[0].count, 0);
  assert.equal(rooms("report", "2027-01").rooms[0].count, 1);
  rooms("cancel", id);
  assert.equal(rooms("report", "2027-01").rooms[0].count, 0);
  assert.throws(() => rooms("cancel", id), RuleError);
});
