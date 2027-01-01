import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monthOf } from "./time.mjs";

const folder = () => process.env.ROOMS_DATA ?? "data";
const monthFile = (month) => `bookings-${month}.json`;

function read(name, empty) {
  const path = join(folder(), name);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : empty;
}

function write(name, value) {
  mkdirSync(folder(), { recursive: true });
  const path = join(folder(), name);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export const loadMonth = (month) => read(monthFile(month), []);
export const saveMonth = (month, bookings) => write(monthFile(month), bookings);

export function months() {
  if (!existsSync(folder())) return [];
  return readdirSync(folder())
    .map((name) => /^bookings-(\d{4}-\d{2})\.json$/.exec(name)?.[1])
    .filter(Boolean)
    .sort();
}

/** 그 날짜의 살아 있는 예약 */
export function bookingsOn(date) {
  return loadMonth(monthOf(date)).filter((b) => b.date === date && !b.canceled);
}

export function findBooking(id) {
  for (const month of months()) {
    const found = loadMonth(month).find((b) => b.id === id);
    if (found) return found;
  }
  return null;
}

/** 새로 넣거나, 같은 번호를 바꿔 넣는다. 다른 달로 옮기면 파일도 옮긴다. */
export function putBooking(booking, before = null) {
  const month = monthOf(booking.date);
  const rest = loadMonth(month).filter((b) => b.id !== booking.id);
  saveMonth(month, [...rest, booking]);
  if (before && monthOf(before.date) !== month) {
    saveMonth(monthOf(before.date), loadMonth(monthOf(before.date)).filter((b) => b.id !== booking.id));
  }
}

export function nextId() {
  const { last } = read("counter.json", { last: 0 });
  write("counter.json", { last: last + 1 });
  return `r${String(last + 1).padStart(4, "0")}`;
}

export const loadClosures = () => read("closures.json", []);
export const saveClosures = (closures) => write("closures.json", closures);
