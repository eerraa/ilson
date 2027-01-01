import { pieces } from "./span.mjs";
import { usesOn } from "./store.mjs";

/** 같은 방에서 시간이 겹치는 예약을 찾는다. 자기 자신은 뺀다. */
export function findOverlap(booking) {
  for (const { date, from, to } of pieces(booking)) {
    const other = usesOn(date).find((use) =>
      use.booking.id !== booking.id && use.booking.room === booking.room && from < use.to && use.from < to);
    if (other) return other.booking;
  }
  return null;
}
