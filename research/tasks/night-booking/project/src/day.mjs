import { closureOf } from "./closures.mjs";
import { hoursOn } from "./hours.mjs";
import { rooms } from "./settings.mjs";
import { bookingsOn } from "./store.mjs";
import { checkDate, toClock, toMinutes } from "./time.mjs";

function freeTimes(room, date, bookings) {
  if (closureOf(room, date)) return [];
  const { from, to } = hoursOn(date);
  const free = [];
  let at = from;
  for (const b of bookings) {
    if (toMinutes(b.start) > at) free.push({ start: toClock(at), end: b.start });
    at = Math.max(at, toMinutes(b.end));
  }
  if (at < to) free.push({ start: toClock(at), end: toClock(to) });
  return free;
}

export function dayView(date) {
  checkDate(date);
  const all = bookingsOn(date).sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  return {
    date,
    rooms: Object.keys(rooms).map((room) => {
      const bookings = all.filter((b) => b.room === room);
      return {
        room,
        bookings: bookings.map(({ id, member, start, end }) => ({ id, member, start, end })),
        free: freeTimes(room, date, bookings),
      };
    }),
  };
}
