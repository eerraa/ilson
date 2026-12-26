import { ContactError } from "./errors.mjs";
import { isPhone } from "./phone.mjs";
import { load, save } from "./store.mjs";

const byName = (a, b) => a.name.localeCompare(b.name, "ko") || a.id - b.id;

export const all = () => load().contacts.sort(byName);

export function add({ name, phones = [], company = "", memo = "" }) {
  if (!name?.trim()) throw new ContactError("이름을 적어 주세요.");
  for (const phone of phones) if (!isPhone(phone)) throw new ContactError(`전화번호를 읽을 수 없습니다: ${phone}`);
  const book = load();
  const contact = { id: book.last + 1, name: name.trim(), company, phones, memo };
  save({ last: contact.id, contacts: [...book.contacts, contact] });
  return contact;
}

export function remove(id) {
  const book = load();
  const contact = book.contacts.find((c) => c.id === Number(id));
  if (!contact) throw new ContactError(`없는 번호입니다: ${id}`);
  save({ ...book, contacts: book.contacts.filter((c) => c !== contact) });
  return contact;
}
