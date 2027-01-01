import { all } from "./book.mjs";
import { ContactError } from "./errors.mjs";

const plain = (text) => text.normalize("NFC").toLowerCase().trim();

export function find(query) {
  const word = plain(query ?? "");
  if (!word) throw new ContactError("찾을 말을 적어 주세요.");
  return all().filter(({ name, company, memo, phones }) =>
    [name, company, memo, ...phones].some((text) => plain(text).includes(word)));
}
