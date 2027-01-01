import { bookingsOn } from "./store.mjs";
import { memberDayMinutes } from "./settings.mjs";
import { toMinutes } from "./time.mjs";

/** 이 예약까지 넣으면 회원의 하루 한도를 넘는지 본다. */
export function overMemberLimit({ id, member, date, start, end }) {
  const used = bookingsOn(date)
    .filter((b) => b.member === member && b.id !== id)
    .reduce((sum, b) => sum + toMinutes(b.end) - toMinutes(b.start), 0);
  return used + toMinutes(end) - toMinutes(start) > memberDayMinutes;
}
