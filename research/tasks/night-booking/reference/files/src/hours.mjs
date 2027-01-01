import { openHours } from "./settings.mjs";
import { pieces } from "./span.mjs";
import { toMinutes, weekday } from "./time.mjs";

export function hoursOn(date) {
  const { open, close } = openHours[weekday(date)];
  return { from: toMinutes(open), to: toMinutes(close) };
}

export function withinHours(booking) {
  return pieces(booking).every(({ date, from, to }) => {
    const hours = hoursOn(date);
    return from >= hours.from && to <= hours.to;
  });
}
