import { longBooking, night, rooms, slotMinutes } from "./settings.mjs";
import { lengthOf, pieces } from "./span.mjs";
import { isWeekend, toMinutes } from "./time.mjs";

const isNight = (minute) => minute >= toMinutes(night.from) || minute < toMinutes(night.to);

export function priceOf(booking) {
  let sum = 0;
  for (const { date, from, to } of pieces(booking)) {
    const base = isWeekend(date) ? rooms[booking.room].weekend : rooms[booking.room].weekday;
    for (let minute = from; minute < to; minute += slotMinutes) {
      sum += isNight(minute) ? (base * night.rate) / 100 : base;
    }
  }
  if (lengthOf(booking) >= longBooking.minutes) sum = (sum * (100 - longBooking.discount)) / 100;
  return Math.floor(sum / 100) * 100;
}
