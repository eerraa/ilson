import { remindBeforeMinutes } from "./settings.mjs";
import { bookingsOn } from "./store.mjs";
import { checkDate, toMinutes } from "./time.mjs";

/** at: "2026-12-24 15:50" */
export function reminders(at) {
  const [date, clock] = (at ?? "").split(" ");
  checkDate(date);
  const now = toMinutes(clock);
  const due = bookingsOn(date).filter((b) => {
    const left = toMinutes(b.end) - now;
    return left > 0 && left <= remindBeforeMinutes;
  });
  return { at, bookings: due.map(({ id, room, member }) => ({ id, room, member })) };
}
