import { RuleError } from "./errors.mjs";
import { rooms } from "./settings.mjs";
import { bookingsOn, loadClosures, saveClosures } from "./store.mjs";
import { checkDate } from "./time.mjs";

/** 휴무 기록이 있으면 돌려준다. room이 null인 기록은 전체 휴무다. */
export function closureOf(room, date) {
  return loadClosures().find((c) => c.date === date && (c.room === null || c.room === room)) ?? null;
}

export function closeDay(date, { room = null, reason = "" } = {}) {
  checkDate(date);
  if (room !== null && !rooms[room]) throw new RuleError(`없는 방입니다: ${room}`);
  const booked = bookingsOn(date).find((b) => room === null || b.room === room);
  if (booked) throw new RuleError(`${date}에 예약 ${booked.id}이 있어 휴무로 정할 수 없습니다.`);
  const closure = { date, room, reason };
  saveClosures([...loadClosures().filter((c) => c.date !== date || c.room !== room), closure]);
  return closure;
}
