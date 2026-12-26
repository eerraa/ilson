import { parseArgs } from "node:util";
import { change } from "./changes.mjs";
import { close } from "./close.mjs";
import { StockError } from "./errors.mjs";
import { exportCsv } from "./export.mjs";
import { saveItem } from "./items.mjs";
import { messages } from "./messages.mjs";
import { report } from "./report.mjs";
import { undo } from "./undo.mjs";
import { list, low, show } from "./views.mjs";

const lines = (rows) => rows.map(messages.itemLine).join("");
const changeCommand = (type) => ({
  run: ([sku, qty], { ref }) => change(type, sku, qty, ref),
  print: messages.changed,
});

const commands = {
  item: { run: ([sku, name], { min }) => saveItem(sku, name, min), print: ({ sku, name }) => messages.itemSaved(sku, name) },
  receive: changeCommand("receive"),
  ship: changeCommand("ship"),
  count: changeCommand("count"),
  undo: { run: ([ref]) => undo(ref), print: messages.changed },
  close: { run: ([month]) => close(month), print: ({ month }) => messages.closed(month) },
  list: { run: list, print: lines },
  show: {
    run: ([sku]) => show(sku),
    print: ({ history, ...item }) => messages.itemLine(item) + history.map((h) => messages.historyLine(messages.types[h.type], h)).join(""),
  },
  low: { run: low, print: lines },
  report: { run: ([month]) => report(month), print: (rows) => rows.map(messages.reportLine).join("") },
  export: { run: () => ({ csv: exportCsv() }), print: ({ csv }) => csv },
  help: { run: () => ({ text: messages.help }), print: ({ text }) => text },
};

export function main(argv) {
  const { values, positionals: [name, ...rest] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: "boolean" }, ref: { type: "string" }, min: { type: "string" } },
  });
  const command = Object.hasOwn(commands, name ?? "") ? commands[name] : null;
  if (!command) throw new StockError(messages.unknownCommand(name));
  const result = command.run(rest, values);
  return values.json ? `${JSON.stringify(result)}\n` : command.print(result);
}
