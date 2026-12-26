const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => entities[c]);

const lookup = (name, scopes) => {
  for (const scope of scopes) if (Object.hasOwn(scope, name)) return scope[name];
  throw new Error(`틀에 쓴 이름을 모릅니다: ${name}`);
};

/**
 * {{이름}}은 값으로, {{t.이름}}은 문구로 바꾼다.
 * {{#if 이름}} … {{/if}}는 값이 있을 때만, {{#each 이름}} … {{/each}}는 하나마다 쓴다.
 * 이 표시만 있는 줄은 줄째로 없어진다.
 */
export function fill(template, data, messages, escape = String) {
  const text = template.replace(/^[ \t]*(\{\{[#/][^}]+\}\})[ \t]*\n/gm, "$1");
  const run = (part, scopes) => part
    .replace(/\{\{#(if|each) (\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, kind, name, body) => {
      const value = lookup(name, scopes);
      if (kind === "if") return value ? run(body, scopes) : "";
      return value.map((one) => run(body, [one, ...scopes])).join("");
    })
    .replace(/\{\{(t\.)?(\w+)\}\}/g, (_, message, name) => escape(lookup(name, message ? [messages] : scopes)));
  return run(text, [data]);
}
