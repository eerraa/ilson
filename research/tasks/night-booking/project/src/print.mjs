import { rooms } from "./settings.mjs";

const won = (n) => `${n.toLocaleString("ko-KR")}원`;

export const printBooking = (b) =>
  `${b.id} ${rooms[b.room].name} ${b.member} ${b.date} ${b.start}-${b.end} ${won(b.price)}\n`;

export function printDay({ date, rooms: list }) {
  const lines = [date];
  for (const { room, bookings, free } of list) {
    lines.push(`[${rooms[room].name}]`);
    for (const b of bookings) lines.push(`  ${b.start}-${b.end} ${b.member} (${b.id})`);
    lines.push(`  빈 시간: ${free.map((f) => `${f.start}-${f.end}`).join(", ") || "없음"}`);
  }
  return `${lines.join("\n")}\n`;
}

export function printReport({ month, rooms: list }) {
  const lines = [month];
  for (const r of list) lines.push(`${rooms[r.room].name}: ${r.minutes / 60}시간, ${r.count}건, ${won(r.revenue)}`);
  return `${lines.join("\n")}\n`;
}

export function printReminders({ bookings }) {
  return bookings.map((b) => `${rooms[b.room].name} ${b.member}님 곧 끝나는 시간입니다. (${b.id})\n`).join("");
}
