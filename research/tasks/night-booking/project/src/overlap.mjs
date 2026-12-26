import { bookingsOn } from "./store.mjs";
import { toMinutes } from "./time.mjs";

/** 같은 방에서 시간이 겹치는 예약을 찾는다. 자기 자신은 뺀다. */
export function findOverlap({ id, room, date, start, end }) {
  return bookingsOn(date).find((other) =>
    other.id !== id &&
    other.room === room &&
    toMinutes(start) < toMinutes(other.end) &&
    toMinutes(other.start) < toMinutes(end)) ?? null;
}
