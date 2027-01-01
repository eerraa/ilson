import { loadMonth, months, saveMonth } from "./store.mjs";
import { checkDate } from "./time.mjs";

/** 기준 날짜가 되기 전에 끝난 예약을 지운다. */
export function prune(before) {
  checkDate(before);
  let removed = 0;
  for (const month of months()) {
    const bookings = loadMonth(month);
    const kept = bookings.filter((b) => b.date >= before);
    if (kept.length === bookings.length) continue;
    removed += bookings.length - kept.length;
    saveMonth(month, kept);
  }
  return { removed };
}
