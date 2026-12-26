import { openHours } from "./settings.mjs";
import { toMinutes, weekday } from "./time.mjs";

export function hoursOn(date) {
  const { open, close } = openHours[weekday(date)];
  return { from: toMinutes(open), to: toMinutes(close) };
}

export function withinHours({ date, start, end }) {
  const { from, to } = hoursOn(date);
  return toMinutes(start) >= from && toMinutes(end) <= to;
}
