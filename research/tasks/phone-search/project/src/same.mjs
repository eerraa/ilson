import { all } from "./book.mjs";
import { digits } from "./phone.mjs";

/** 전화번호가 같은 연락처. 하이픈을 다르게 적었어도 같은 번호로 본다. */
export function samePhones() {
  const groups = new Map();
  for (const contact of all()) {
    for (const phone of new Set(contact.phones.map(digits))) groups.set(phone, [...(groups.get(phone) ?? []), contact]);
  }
  return [...groups].filter(([, contacts]) => contacts.length > 1).map(([phone, contacts]) => ({ phone, contacts }));
}
