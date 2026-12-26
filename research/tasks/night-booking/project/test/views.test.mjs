import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { RuleError } from "../src/errors.mjs";
import { freshData, rooms } from "./helpers.mjs";

test("하루 현황에 예약과 빈 시간이 나온다", (t) => {
  freshData(t);
  rooms("book", "A", "이바다", "2026-12-23", "18:00", "20:00");
  rooms("book", "A", "김하늘", "2026-12-23", "10:00", "12:00");
  const [a] = rooms("day", "2026-12-23").rooms;
  assert.deepEqual(a.bookings.map((b) => b.member), ["김하늘", "이바다"]);
  assert.deepEqual(a.free, [{ start: "12:00", end: "18:00" }, { start: "20:00", end: "24:00" }]);
});

test("휴무에는 예약을 받지 않고, 예약이 있으면 휴무로 정하지 않는다", (t) => {
  freshData(t);
  rooms("close", "2026-12-25", "--reason", "성탄절");
  assert.throws(() => rooms("book", "A", "김하늘", "2026-12-25", "14:00", "15:00"), /성탄절/);
  assert.deepEqual(rooms("day", "2026-12-25").rooms[0].free, []);
  rooms("book", "A", "김하늘", "2026-12-28", "14:00", "15:00");
  assert.throws(() => rooms("close", "2026-12-28"), RuleError);
  assert.ok(rooms("close", "2026-12-28", "--room", "B"));
});

test("월 보고는 방별로 시간과 매출을 더한다", (t) => {
  freshData(t);
  rooms("book", "A", "김하늘", "2026-12-23", "14:00", "16:00");
  rooms("book", "A", "이바다", "2026-12-28", "14:00", "15:30");
  assert.deepEqual(rooms("report", "2026-12").rooms[0], { room: "A", minutes: 210, count: 2, revenue: 42000 });
});

test("끝나기 10분 전부터 알린다", (t) => {
  freshData(t);
  const { id } = rooms("book", "A", "김하늘", "2026-12-23", "22:00", "24:00");
  assert.deepEqual(rooms("remind", "2026-12-23 23:49").bookings, []);
  assert.equal(rooms("remind", "2026-12-23 23:50").bookings[0].id, id);
});

test("달력으로 내보낸다", (t) => {
  freshData(t);
  rooms("book", "A", "김하늘", "2026-12-31", "22:00", "24:00");
  const text = main(["calendar", "2026-12"]);
  assert.match(text, /DTSTART:20261231T220000\r\nDTEND:20270101T000000/);
});

test("지난 예약을 정리한다", (t) => {
  freshData(t);
  rooms("book", "A", "김하늘", "2026-12-22", "22:00", "24:00");
  rooms("book", "A", "김하늘", "2026-12-23", "14:00", "16:00");
  assert.equal(rooms("prune", "2026-12-23").removed, 1);
  assert.equal(rooms("day", "2026-12-23").rooms[0].bookings.length, 1);
});
