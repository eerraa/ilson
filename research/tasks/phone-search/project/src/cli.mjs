import { parseArgs } from "node:util";
import { add, all, remove } from "./book.mjs";
import { ContactError } from "./errors.mjs";
import { printContact, printContacts, printSame } from "./print.mjs";
import { samePhones } from "./same.mjs";
import { find } from "./search.mjs";
import { vcards } from "./vcard.mjs";

const commands = {
  add: { run: ([name], { phone, company, memo }) => add({ name, phones: phone, company, memo }), print: printContact },
  remove: { run: ([id]) => remove(id), print: (c) => `${c.name}을 지웠습니다.\n` },
  list: { run: all, print: printContacts },
  find: { run: (words) => find(words.join(" ")), print: printContacts },
  same: { run: samePhones, print: printSame },
  vcard: { run: () => ({ text: vcards() }), print: ({ text }) => text },
};

export function main(argv) {
  const { values, positionals: [name, ...rest] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      phone: { type: "string", multiple: true },
      company: { type: "string" },
      memo: { type: "string" },
    },
  });
  const command = Object.hasOwn(commands, name ?? "") ? commands[name] : null;
  if (!command) throw new ContactError(`쓸 수 있는 명령: ${Object.keys(commands).join(", ")}`);
  const result = command.run(rest, values);
  return values.json ? `${JSON.stringify(result)}\n` : command.print(result);
}
