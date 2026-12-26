import { rooms } from "./settings.mjs";
import { loadMonth } from "./store.mjs";
import { addDays, checkMonth } from "./time.mjs";

// 달력 형식에는 24:00이 없어서 다음 날 0시로 적는다.
function stamp(date, clock) {
  const [day, time] = clock === "24:00" ? [addDays(date, 1), "00:00"] : [date, clock];
  return `${day.replaceAll("-", "")}T${time.replace(":", "")}00`;
}

const escape = (text) => text.replace(/[\\;,]/g, (c) => `\\${c}`);

export function monthCalendar(month) {
  checkMonth(month);
  const events = loadMonth(month).filter((b) => !b.canceled).flatMap((b) => [
    "BEGIN:VEVENT",
    `UID:${b.id}@practice-rooms`,
    `DTSTART:${stamp(b.date, b.start)}`,
    `DTEND:${stamp(b.date, b.end)}`,
    `SUMMARY:${escape(`${rooms[b.room].name} ${b.member}`)}`,
    "END:VEVENT",
  ]);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//practice-rooms//KO", ...events, "END:VCALENDAR", ""].join("\r\n");
}
