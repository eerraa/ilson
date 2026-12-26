import { rooms } from "./settings.mjs";
import { loadMonth } from "./store.mjs";
import { checkMonth, toMinutes } from "./time.mjs";

export function monthReport(month) {
  checkMonth(month);
  const bookings = loadMonth(month).filter((b) => !b.canceled);
  return {
    month,
    rooms: Object.keys(rooms).map((room) => {
      const mine = bookings.filter((b) => b.room === room);
      return {
        room,
        minutes: mine.reduce((sum, b) => sum + toMinutes(b.end) - toMinutes(b.start), 0),
        count: mine.length,
        revenue: mine.reduce((sum, b) => sum + b.price, 0),
      };
    }),
  };
}
