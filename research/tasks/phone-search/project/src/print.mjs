export const printContact = ({ id, name, company, phones, memo }) =>
  `${[`${id}.`, name, company && `(${company})`, phones.join(", "), memo && `- ${memo}`].filter(Boolean).join(" ")}\n`;

export const printContacts = (contacts) => contacts.map(printContact).join("");

export const printSame = (groups) => groups.map(({ phone, contacts }) => `${phone}\n${contacts.map((c) => `  ${printContact(c)}`).join("")}`).join("");
