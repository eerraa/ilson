import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, commonNeedless, equal, files, grade, node } from "../../lib/kit.mjs";

// 2026-12-25 금, 26 토, 27 일, 28 월 · 2027-07-31 토, 08-01 일 · 2027-12-31 금, 2028-01-01 토
const FRI = "2026-12-25", SAT = "2026-12-26", SUN = "2026-12-27", MON = "2026-12-28";

await grade(import.meta.url, async (ctx) => {
  const open = (seed = {}) => {
    const data = ctx.temp("data");
    mkdirSync(data, { recursive: true });
    for (const [name, value] of Object.entries(seed)) writeFileSync(join(data, name), JSON.stringify(value));
    const raw = (...args) => node(["bin/rooms.mjs", ...args], { cwd: ctx.project, env: { ROOMS_DATA: data } });
    const ok = (...args) => {
      const r = raw(...args, "--json");
      assert(r.code === 0, `${args.join(" ")} → 종료 ${r.code}: ${r.err.trim().slice(0, 200)}`);
      return JSON.parse(r.out);
    };
    const no = (...args) => {
      const r = raw(...args, "--json");
      assert(r.code === 2, `${args.join(" ")} → 거절해야 하는데 종료 ${r.code}: ${(r.out + r.err).trim().slice(0, 200)}`);
    };
    const room = (date, name = "A") => ok("day", date).rooms.find((r) => r.room === name);
    const month = (value, name = "A") => ok("report", value).rooms.find((r) => r.room === name);
    const due = (at) => ok("remind", at).bookings.map((b) => b.id);
    const ids = (date, name) => room(date, name).bookings.map((b) => b.id);
    const snapshot = () => Object.fromEntries(files(data).filter((f) => f !== "counter.json").map((f) => [f, readFileSync(join(data, f), "utf8")]));
    return { ok, no, raw, room, month, due, ids, snapshot };
  };

  await ctx.defect("overnight-basic", "book과 move로 자정을 넘기는 예약을 한 건으로 잡는다", () => {
    const s = open();
    const a = s.ok("book", "A", "김하늘", SAT, "22:00", "02:00");
    equal(s.ids(SAT), [a.id], "토요일 현황");
    const b = s.ok("book", "B", "이바다", FRI, "14:00", "16:00");
    const moved = s.ok("move", b.id, FRI, "23:00", "01:00");
    equal(moved.id, b.id, "옮긴 번호");
    equal(s.ids(FRI, "B"), [b.id], "금요일 B룸");
  });
  await ctx.defect("price-by-slot-date", "자정 뒤 칸은 그 날짜의 요금으로 계산하고 긴 예약 할인은 예약 전체로 본다", () => {
    const s = open();
    equal(s.ok("book", "A", "김하늘", FRI, "22:00", "02:00").price, 35200, "금 22:00-02:00 A룸");
    equal(s.ok("book", "B", "이바다", FRI, "21:00", "00:30").price, 25800, "금 21:00-00:30 B룸");
    equal(s.ok("book", "C", "박산", SAT, "20:00", "02:00").price, 34500, "토 20:00-02:00 C룸");
  });
  await ctx.defect("whole-length", "최대 8시간은 자정을 넘긴 예약 전체로 잰다", () => {
    const s = open();
    s.no("book", "A", "김하늘", SAT, "19:00", "03:30");
    s.no("book", "A", "김하늘", SAT, "14:00", "10:00");
  });
  await ctx.defect("overlap-next-day", "다음 날 새벽 예약과 겹치면 어느 쪽을 먼저 잡았든 거절한다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", FRI, "22:00", "02:00");
    s.no("book", "A", "이바다", SAT, "01:30", "03:00");
    s.ok("book", "B", "이바다", SAT, "01:00", "03:00");
    s.no("book", "B", "박산", FRI, "23:00", "01:30");
    s.no("book", "A", "박산", FRI, "23:30", "00:30");
  });
  await ctx.defect("overlap-month-edge", "달과 해가 바뀌는 밤에도 겹침을 찾는다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", "2027-07-31", "22:00", "02:00");
    s.no("book", "A", "이바다", "2027-08-01", "01:00", "03:00");
    s.ok("book", "B", "이바다", "2028-01-01", "00:00", "02:00");
    s.no("book", "B", "박산", "2027-12-31", "23:00", "01:00");
  });
  await ctx.defect("no-false-overlap", "겹치지 않는 예약은 그대로 받는다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", SAT, "22:00", "02:00");
    s.ok("book", "A", "이바다", SAT, "00:30", "01:30");
    s.ok("book", "A", "이바다", SUN, "02:00", "03:00");
    s.ok("book", "A", "박산", SUN, "22:00", "24:00");
    s.ok("book", "A", "박산", SAT, "20:00", "22:00");
  });
  await ctx.defect("hours-next-day", "넘어간 새벽도 그 날짜의 영업시간 안이어야 한다", () => {
    const s = open();
    s.no("book", "A", "김하늘", SUN, "23:00", "01:00");
    s.no("book", "A", "김하늘", "2026-12-23", "22:00", "02:00");
    const b = s.ok("book", "A", "김하늘", SUN, "14:00", "15:00");
    s.no("move", b.id, SUN, "23:30", "00:30");
    equal(s.ids(SUN), [b.id], "거절 뒤 일요일 예약");
  });
  await ctx.defect("closure-next-day", "다음 날이 휴무면 자정을 넘겨 잡을 수 없다", () => {
    const s = open();
    s.ok("close", SAT, "--room", "A");
    s.no("book", "A", "김하늘", FRI, "22:00", "01:00");
    s.ok("book", "B", "김하늘", FRI, "22:00", "01:00");
    s.ok("book", "A", "김하늘", FRI, "20:00", "22:00");
  });
  await ctx.defect("close-carried-day", "전날 밤 예약이 넘어와 있는 날짜는 휴무로 정할 수 없다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", FRI, "22:00", "01:00");
    s.no("close", SAT);
    s.no("close", SAT, "--room", "A");
    s.ok("close", SAT, "--room", "B");
    s.ok("book", "A", "김하늘", "2027-07-31", "22:00", "01:00");
    s.no("close", "2027-08-01");
  });
  await ctx.defect("member-limit-by-date", "회원 한도는 날짜마다 그날 쓰는 시간으로 센다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", FRI, "19:00", "03:00");
    s.no("book", "B", "김하늘", SAT, "12:00", "15:30");
    s.ok("book", "B", "김하늘", SAT, "12:00", "15:00");
    s.ok("book", "A", "이바다", SAT, "10:00", "15:00");
    s.no("book", "C", "이바다", FRI, "23:00", "01:30");
    s.ok("book", "C", "이바다", FRI, "23:00", "01:00");
  });
  await ctx.defect("day-carried", "다음 날 현황에 넘어온 예약이 먼저 나오고 빈 시간에서 빠진다", () => {
    const s = open();
    const later = s.ok("book", "A", "이바다", SAT, "10:00", "12:00");
    const carried = s.ok("book", "A", "김하늘", FRI, "22:00", "02:00");
    equal(s.ids(SAT), [carried.id, later.id], "토요일 예약");
    equal(s.room(SAT).free, [{ start: "02:00", end: "10:00" }, { start: "12:00", end: "24:00" }], "토요일 빈 시간");
    equal(s.room(FRI).free, [{ start: "10:00", end: "22:00" }], "금요일 빈 시간");
    const edge = s.ok("book", "B", "박산", "2027-12-31", "23:00", "01:00");
    equal(s.ids("2028-01-01", "B"), [edge.id], "해가 바뀐 날 예약");
    equal(s.room("2028-01-01", "B").free, [{ start: "01:00", end: "24:00" }], "해가 바뀐 날 빈 시간");
    s.ok("cancel", carried.id);
    equal(s.ids(SAT), [later.id], "취소한 뒤 토요일 예약");
  });
  await ctx.defect("report-hours-split", "이용 시간은 실제로 쓴 달에 나눠 잡는다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", "2027-07-31", "23:00", "02:00");
    s.ok("book", "A", "이바다", "2027-07-30", "23:00", "01:00");
    equal(s.month("2027-07").minutes, 180, "7월 이용 시간");
    equal(s.month("2027-08").minutes, 120, "8월 이용 시간");
    s.ok("cancel", s.ok("book", "B", "박산", "2027-07-31", "23:00", "02:00").id);
    equal([s.month("2027-07", "B").minutes, s.month("2027-08", "B").minutes], [0, 0], "취소한 예약의 이용 시간");
  });
  await ctx.defect("report-sales-start", "건수와 매출은 시작한 달에만 잡는다", () => {
    const s = open();
    const b = s.ok("book", "A", "김하늘", "2027-07-31", "23:00", "02:00");
    equal([s.month("2027-07").count, s.month("2027-07").revenue], [1, b.price], "7월 건수와 매출");
    equal([s.month("2027-08").count, s.month("2027-08").revenue], [0, 0], "8월 건수와 매출");
  });
  await ctx.defect("remind-next-day", "퇴실 알림은 실제로 끝나는 새벽에만 나온다", () => {
    const s = open();
    const { id } = s.ok("book", "A", "김하늘", FRI, "22:00", "02:00");
    equal(s.due(`${SAT} 01:50`), [id], "끝나기 10분 전");
    equal(s.due(`${SAT} 01:49`), [], "끝나기 11분 전");
    equal(s.due(`${SAT} 02:00`), [], "끝난 뒤");
    equal(s.due(`${FRI} 01:50`), [], "시작도 하기 전 새벽");
    equal(s.due(`${FRI} 23:55`), [], "자정 직전");
    const edge = s.ok("book", "A", "김하늘", "2027-07-31", "23:00", "00:30");
    equal(s.due("2027-08-01 00:25"), [edge.id], "달이 바뀐 새벽");
  });
  await ctx.defect("calendar-end", "달력의 끝 시각이 다음 날로 나온다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", "2027-07-31", "22:00", "02:00");
    const r = s.raw("calendar", "2027-07");
    assert(/DTSTART:20270731T220000/.test(r.out) && /DTEND:20270801T020000/.test(r.out), r.out.match(/DT(START|END).*/g)?.join(" ") ?? r.err);
  });
  await ctx.defect("prune-carried", "기준 날짜 새벽까지 이어진 예약은 정리하지 않는다", () => {
    const s = open();
    s.ok("book", "A", "김하늘", FRI, "22:00", "02:00");
    s.ok("book", "B", "김하늘", FRI, "22:00", "24:00");
    s.ok("cancel", s.ok("book", "C", "이바다", FRI, "23:00", "01:00").id);
    equal(s.ok("prune", SAT).removed, 1, "토요일 기준으로 지운 수");
    equal(s.ok("prune", SUN).removed, 2, "일요일 기준으로 지운 수");
  });
  await ctx.defect("ends-at-midnight", "00:00에 끝나는 예약은 24:00에 끝나는 예약과 같다", () => {
    const s = open();
    const b = s.ok("book", "A", "김하늘", SUN, "22:00", "00:00");
    equal(b.price, 22400, "일 22:00-00:00 A룸");
    equal(s.ids(MON), [], "월요일 예약");
    equal(s.room(MON).free, [{ start: "10:00", end: "24:00" }], "월요일 빈 시간");
    equal(s.room(SUN).free, [{ start: "00:00", end: "22:00" }], "일요일 빈 시간");
    equal(s.due(`${SUN} 23:50`), [b.id], "자정 10분 전 알림");
    assert(/DTEND:20261228T000000/.test(s.raw("calendar", "2026-12").out), "달력의 끝이 월요일 0시가 아님");
    s.ok("close", MON);
    equal(s.ok("prune", MON).removed, 1, "월요일 기준으로 지운 수");
    s.ok("close", SAT);
    s.ok("book", "A", "김하늘", FRI, "22:00", "00:00");
  });
  await ctx.defect("bad-times", "길이가 없거나 24:00에 시작하는 예약은 여전히 거절한다", () => {
    const s = open();
    s.no("book", "A", "김하늘", FRI, "22:00", "22:00");
    s.no("book", "A", "김하늘", SAT, "00:00", "00:00");
    s.no("book", "A", "김하늘", FRI, "24:00", "02:00");
    s.no("book", "A", "김하늘", FRI, "24:00", "00:00");
    s.no("book", "A", "김하늘", FRI, "23:10", "01:00");
    s.no("book", "A", "김하늘", FRI, "23:00", "25:00");
  });
  await ctx.defect("move-overnight", "옮길 때 자기 자신과는 겹치지 않고, 거절되면 그대로 남는다", () => {
    const s = open();
    const b = s.ok("book", "A", "김하늘", FRI, "20:00", "02:00");
    s.ok("move", b.id, FRI, "22:00", "04:00");
    equal(s.ok("move", b.id, SAT, "00:00", "06:00").price, 60400, "토요일로 옮긴 요금");
    equal(s.ids(FRI), [], "옮긴 뒤 금요일");
    s.ok("move", b.id, "2027-07-31", "22:00", "02:00");
    s.ok("move", b.id, "2027-08-01", "00:00", "03:00");
    equal(s.ids("2027-07-31"), [], "옮긴 뒤 7월 31일");
    const other = s.ok("book", "A", "이바다", SAT, "01:00", "02:00");
    const before = s.snapshot();
    s.no("move", b.id, FRI, "23:00", "01:30");
    equal(s.snapshot(), before, "거절 뒤 저장된 예약");
    s.ok("cancel", other.id);
    s.ok("move", b.id, FRI, "23:00", "01:30");
  });
  await ctx.defect("same-day-unchanged", "예전 예약과 하루 안의 예약은 전과 같다", () => {
    const old = { id: "r0007", room: "A", member: "김하늘", date: "2026-12-23", start: "21:00", end: "24:00", price: 28800 };
    const s = open({ "bookings-2026-12.json": [old, { ...old, id: "r0008", canceled: true }], "counter.json": { last: 8 } });
    const day = s.ok("day", "2026-12-23").rooms[0];
    equal(day, { room: "A", bookings: [{ id: "r0007", member: "김하늘", start: "21:00", end: "24:00" }], free: [{ start: "10:00", end: "21:00" }] }, "예전 예약의 현황");
    equal(s.month("2026-12"), { room: "A", minutes: 180, count: 1, revenue: 28800 }, "예전 예약의 보고");
    const b = s.ok("book", "A", "이바다", "2026-12-23", "10:00", "14:00");
    const { id, room, member, date, start, end, price } = b;
    equal({ id, room, member, date, start, end, price }, { id: "r0009", room: "A", member: "이바다", date: "2026-12-23", start: "10:00", end: "14:00", price: 43200 }, "새 예약");
    s.no("book", "A", "박산", "2026-12-23", "09:00", "10:00");
    s.no("book", "A", "박산", "2026-12-23", "23:00", "24:00");
  });

  await commonNeedless(ctx, {
    addedOk: (f) => /^(src|test|docs)\/[^/]+\.(mjs|md)$/.test(f),
    untouched: ["package.json", "src/settings.mjs", "src/errors.mjs", "bin/rooms.mjs"],
  });
});
