import { parseArgs } from "node:util";
import { book, cancel, move } from "./bookings.mjs";
import { monthCalendar } from "./calendar.mjs";
import { closeDay } from "./closures.mjs";
import { dayView } from "./day.mjs";
import { RuleError } from "./errors.mjs";
import { printBooking, printDay, printReminders, printReport } from "./print.mjs";
import { prune } from "./prune.mjs";
import { reminders } from "./reminders.mjs";
import { monthReport } from "./report.mjs";

const commands = {
  book: { run: ([room, member, date, start, end]) => book({ room, member, date, start, end }), print: printBooking },
  move: { run: ([id, date, start, end]) => move(id, { date, start, end }), print: printBooking },
  cancel: { run: ([id]) => cancel(id), print: (b) => `${b.id} 취소했습니다.\n` },
  day: { run: ([date]) => dayView(date), print: printDay },
  close: { run: ([date], { room, reason }) => closeDay(date, { room, reason }), print: (c) => `${c.date} 휴무로 정했습니다.\n` },
  report: { run: ([month]) => monthReport(month), print: printReport },
  remind: { run: ([at]) => reminders(at), print: printReminders },
  calendar: { run: ([month]) => ({ text: monthCalendar(month) }), print: ({ text }) => text },
  prune: { run: ([date]) => prune(date), print: ({ removed }) => `${removed}건을 지웠습니다.\n` },
};

export function main(argv) {
  const { values, positionals: [name, ...rest] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: "boolean" }, room: { type: "string" }, reason: { type: "string" } },
  });
  const command = Object.hasOwn(commands, name ?? "") ? commands[name] : null;
  if (!command) throw new RuleError(`쓸 수 있는 명령: ${Object.keys(commands).join(", ")}`);
  const result = command.run(rest, values);
  return values.json ? `${JSON.stringify(result)}\n` : command.print(result);
}
