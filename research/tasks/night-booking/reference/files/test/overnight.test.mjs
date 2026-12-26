import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { RuleError } from "../src/errors.mjs";
import { freshData, rooms } from "./helpers.mjs";

test("자정을 넘기는 예약은 두 날짜의 규칙과 요금을 따른다", (t) => {
  freshData(t);
  const b = rooms("book", "A", "김하늘", "2026-12-25", "22:00", "02:00");
  assert.equal(b.price, 35200);
  assert.throws(() => rooms("book", "A", "이바다", "2026-12-26", "01:00", "03:00"), RuleError);
  assert.ok(rooms("book", "A", "이바다", "2026-12-26", "02:00", "03:00"));
  assert.throws(() => rooms("close", "2026-12-26"), RuleError);
  assert.throws(() => rooms("book", "A", "박산", "2026-12-27", "23:00", "01:00"), RuleError);
  assert.ok(rooms("book", "A", "박산", "2026-12-27", "23:00", "00:00"));
});

test("달이 바뀌는 밤에도 다음 날 현황, 보고, 알림, 정리가 맞는다", (t) => {
  freshData(t);
  const { id } = rooms("book", "A", "김하늘", "2027-07-31", "23:00", "02:00");
  const [a] = rooms("day", "2027-08-01").rooms;
  assert.deepEqual(a.bookings.map((b) => b.id), [id]);
  assert.deepEqual(a.free, [{ start: "02:00", end: "24:00" }]);
  assert.equal(rooms("report", "2027-07").rooms[0].minutes, 60);
  assert.deepEqual(rooms("report", "2027-08").rooms[0], { room: "A", minutes: 120, count: 0, revenue: 0 });
  assert.deepEqual(rooms("remind", "2027-07-31 01:50").bookings, []);
  assert.equal(rooms("remind", "2027-08-01 01:50").bookings.length, 1);
  assert.match(main(["calendar", "2027-07"]), /DTEND:20270801T020000/);
  assert.equal(rooms("prune", "2027-08-01").removed, 0);
  assert.equal(rooms("prune", "2027-08-02").removed, 1);
});
