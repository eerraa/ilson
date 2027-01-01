import { RuleError } from "./errors.mjs";

export const DAY = 24 * 60;

/** "14:30" -> 870. 하루의 끝인 "24:00"도 받는다. */
export function toMinutes(clock) {
  const match = /^(\d{2}):(\d{2})$/.exec(clock ?? "");
  const minutes = match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
  if (!match || Number(match[2]) > 59 || minutes > DAY) throw new RuleError(`시각을 읽을 수 없습니다: ${clock}`);
  return minutes;
}

export function toClock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function checkDate(date) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date ?? "") ? new Date(`${date}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new RuleError(`날짜를 읽을 수 없습니다: ${date}`);
  }
  return date;
}

export function checkMonth(month) {
  checkDate(`${month}-01`);
  return month;
}

export function addDays(date, days) {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

/** 일요일이 0 */
export const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
export const isWeekend = (date) => weekday(date) === 0 || weekday(date) === 6;
export const monthOf = (date) => date.slice(0, 7);
