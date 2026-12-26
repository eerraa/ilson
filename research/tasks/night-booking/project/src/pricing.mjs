import { longBooking, night, rooms, slotMinutes } from "./settings.mjs";
import { isWeekend, toMinutes } from "./time.mjs";

const isNight = (minute) => minute >= toMinutes(night.from) || minute < toMinutes(night.to);

export function priceOf({ room, date, start, end }) {
  const from = toMinutes(start), to = toMinutes(end);
  const base = isWeekend(date) ? rooms[room].weekend : rooms[room].weekday;
  let sum = 0;
  for (let minute = from; minute < to; minute += slotMinutes) {
    sum += isNight(minute) ? (base * night.rate) / 100 : base;
  }
  if (to - from >= longBooking.minutes) sum = (sum * (100 - longBooking.discount)) / 100;
  return Math.floor(sum / 100) * 100;
}
