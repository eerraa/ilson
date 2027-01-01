import { addDays, DAY, toMinutes } from "./time.mjs";

/** 시작 날짜의 0시부터 센 시작과 끝. 끝이 시작보다 이르면 다음 날이다. */
export function span({ start, end }) {
  const from = toMinutes(start), to = toMinutes(end);
  return { from, to: to < from ? to + DAY : to };
}

export function lengthOf(booking) {
  const { from, to } = span(booking);
  return to - from;
}

/** 예약이 실제로 방을 쓰는 시간을 날짜별로 나눈다. */
export function pieces(booking) {
  const { from, to } = span(booking);
  const first = { date: booking.date, from, to: Math.min(to, DAY) };
  return to > DAY ? [first, { date: addDays(booking.date, 1), from: 0, to: to - DAY }] : [first];
}
