import { closureOf } from "./closures.mjs";
import { RuleError } from "./errors.mjs";
import { withinHours } from "./hours.mjs";
import { overMemberLimit } from "./limits.mjs";
import { findOverlap } from "./overlap.mjs";
import { priceOf } from "./pricing.mjs";
import { maxBookingMinutes, rooms, slotMinutes } from "./settings.mjs";
import { findBooking, nextId, putBooking } from "./store.mjs";
import { checkDate, toMinutes } from "./time.mjs";

function check(booking) {
  const { room, member, date, start, end } = booking;
  if (!rooms[room]) throw new RuleError(`없는 방입니다: ${room}`);
  if (!member) throw new RuleError("회원 이름이 필요합니다.");
  checkDate(date);
  const from = toMinutes(start), to = toMinutes(end);
  if (from % slotMinutes || to % slotMinutes) throw new RuleError("30분 단위로 예약해 주세요.");
  if (to <= from) throw new RuleError("끝 시각이 시작 시각보다 늦어야 합니다.");
  if (to - from > maxBookingMinutes) throw new RuleError("한 번에 8시간까지 예약할 수 있습니다.");
  if (!withinHours(booking)) throw new RuleError("영업시간이 아닙니다.");
  const closure = closureOf(room, date);
  if (closure) throw new RuleError(`휴무입니다. ${closure.reason}`.trim());
  const other = findOverlap(booking);
  if (other) throw new RuleError(`${other.id} 예약과 겹칩니다.`);
  if (overMemberLimit(booking)) throw new RuleError("한 회원은 하루에 6시간까지 쓸 수 있습니다.");
}

export function book({ room, member, date, start, end }) {
  const booking = { room, member, date, start, end };
  check(booking);
  const saved = { id: nextId(), ...booking, price: priceOf(booking) };
  putBooking(saved);
  return saved;
}

function active(id) {
  const booking = findBooking(id);
  if (!booking) throw new RuleError(`없는 예약입니다: ${id}`);
  if (booking.canceled) throw new RuleError(`이미 취소한 예약입니다: ${id}`);
  return booking;
}

export function move(id, { date, start, end }) {
  const before = active(id);
  const booking = { ...before, date, start, end };
  check(booking);
  const saved = { ...booking, price: priceOf(booking) };
  putBooking(saved, before);
  return saved;
}

export function cancel(id) {
  const booking = { ...active(id), canceled: true };
  putBooking(booking);
  return booking;
}
