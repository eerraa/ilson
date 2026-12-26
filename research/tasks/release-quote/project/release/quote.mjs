#!/usr/bin/env node
// 빌드가 만든 파일입니다. src를 고치고 다시 빌드하세요.
// input.mjs
const $0_input = (() => {
class InputError extends Error {}

const isAmount = (value) => Number.isSafeInteger(value) && value >= 0;

/** 견적 파일의 내용을 확인하고, 없는 항목을 채워 돌려준다. */
function readQuote(raw) {
  const wrong = [];
  const text = (value, name) => {
    if (typeof value !== "string" || !value.trim()) wrong.push(`${name}: 글을 적어 주세요.`);
  };
  const amount = (value, name) => {
    if (!isAmount(value)) wrong.push(`${name}: 0 이상의 정수를 적어 주세요.`);
  };
  text(raw?.number, "number");
  text(raw?.customer, "customer");
  if (!Array.isArray(raw?.items) || !raw.items.length) wrong.push("items: 품목을 하나 이상 적어 주세요.");
  else raw.items.forEach((item, i) => {
    text(item?.name, `items[${i}].name`);
    amount(item?.price, `items[${i}].price`);
    amount(item?.count, `items[${i}].count`);
  });
  if (raw?.shipping !== undefined) amount(raw.shipping, "shipping");
  if (wrong.length) throw new InputError(wrong.join("\n"));
  return {
    number: raw.number,
    customer: raw.customer,
    items: raw.items.map(({ name, price, count, taxFree }) => ({ name, price, count, taxFree: taxFree === true })),
    shipping: raw.shipping ?? 0,
    memo: raw.memo ?? "",
  };
}
return { InputError, readQuote };
})();

// csv.mjs
const $1_csv = (() => {
const cell = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));

function csv(quote, totals, words) {
  const rows = [
    [words.item, words.price, words.count, words.amount],
    ...quote.items.map((item) => [item.name, item.price, item.count, item.price * item.count]),
    [words.goods, "", "", totals.goods],
  ];
  if (totals.shipping) rows.push([words.shipping, "", "", totals.shipping]);
  rows.push([words.vat, "", "", totals.vat], [words.total, "", "", totals.total]);
  return rows.map((row) => `${row.map(cell).join(",")}\n`).join("");
}
return { csv };
})();

// data.mjs
const $2_data = (() => {
const { readFileSync } = process.getBuiltinModule("node:fs");

// 완성본에서는 quote.mjs 옆에 templates.json과 locales.json이 있다.
const load = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

const templates = () => load("./templates.json");
function messages(lang) {
  const all = load("./locales.json");
  return Object.hasOwn(all, lang) ? all[lang] : null;
}
return { templates, messages };
})();

// money.mjs
const $3_money = (() => {
/** 비율을 곱하고 원 미만을 버린다. */
const share = (amount, part, whole) => (whole === 0 ? 0 : Math.floor((amount * part) / whole));

const comma = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
return { share, comma };
})();

// short.mjs
const $4_short = (() => {
const { comma } = $3_money;

/** 문자로 보내는 한 줄: 상품 100,000 + 배송비 3,000 + 부가세 10,300 = 113,300원 */
function short(quote, totals, words) {
  const parts = [`${words.goodsShort} ${comma(totals.goods)}`];
  if (totals.shipping) parts.push(`+ ${words.shipping} ${comma(totals.shipping)}`);
  parts.push(`+ ${words.vat} ${comma(totals.vat)}`);
  return `[${quote.number}] ${parts.join(" ")} = ${comma(totals.total)}${words.won}\n`;
}
return { short };
})();

// template.mjs
const $5_template = (() => {
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => entities[c]);

const lookup = (name, scopes) => {
  for (const scope of scopes) if (Object.hasOwn(scope, name)) return scope[name];
  throw new Error(`틀에 쓴 이름을 모릅니다: ${name}`);
};

/**
 * {{이름}}은 값으로, {{t.이름}}은 문구로 바꾼다.
 * {{#if 이름}} … {{/if}}는 값이 있을 때만, {{#each 이름}} … {{/each}}는 하나마다 쓴다.
 * 이 표시만 있는 줄은 줄째로 없어진다.
 */
function fill(template, data, messages, escape = String) {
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
return { escapeHtml, fill };
})();

// totals.mjs
const $6_totals = (() => {
const { share } = $3_money;

const sum = (items) => items.reduce((total, item) => total + item.price * item.count, 0);

/** 계산 규칙은 docs/money.md */
function totalsOf({ items, shipping }) {
  const goods = sum(items);
  const taxed = sum(items.filter((item) => !item.taxFree));
  // 상품 금액이 0원이면 나눌 비율이 없어서 배송비를 모두 과세로 본다.
  const taxedShipping = goods === 0 ? shipping : share(shipping, taxed, goods);
  const vat = share(taxed + taxedShipping, 10, 100);
  return { goods, shipping, vat, total: goods + shipping + vat };
}
return { totalsOf };
})();

// render.mjs
const $1_render = (() => {
const { csv } = $1_csv;
const { messages, templates } = $2_data;
const { InputError } = $0_input;
const { comma } = $3_money;
const { short } = $4_short;
const { escapeHtml, fill } = $5_template;
const { totalsOf } = $6_totals;

function render(quote, { format, lang }) {
  const words = messages(lang);
  if (!words) throw new InputError(`없는 언어입니다: ${lang}`);
  const totals = totalsOf(quote);
  if (format === "csv") return csv(quote, totals, words);
  if (format === "short") return short(quote, totals, words);
  if (format !== "txt" && format !== "html") throw new InputError(`없는 형식입니다: ${format}`);
  const data = {
    lang,
    number: quote.number,
    customer: quote.customer,
    memo: quote.memo,
    items: quote.items.map((item) => ({
      name: item.name,
      price: comma(item.price),
      count: item.count,
      amount: comma(item.price * item.count),
      taxFree: item.taxFree,
    })),
    goods: comma(totals.goods),
    shipping: totals.shipping ? comma(totals.shipping) : "",
    vat: comma(totals.vat),
    total: comma(totals.total),
  };
  return fill(templates()[`quote.${format}`], data, words, format === "html" ? escapeHtml : String);
}
return { render };
})();

// summary.mjs
const $8_summary = (() => {
const { comma } = $3_money;
const { totalsOf } = $6_totals;

/** 영업팀이 여러 견적을 한꺼번에 볼 때 쓴다. */
function summarize(quotes) {
  const rows = quotes.map((quote) => {
    const { goods, shipping, vat } = totalsOf(quote);
    const supply = goods + shipping;
    return { number: quote.number, supply, vat, total: supply + vat };
  });
  const add = (name) => rows.reduce((sum, row) => sum + row[name], 0);
  return { quotes: rows, supply: add("supply"), vat: add("vat"), total: add("total") };
}

function printSummary({ quotes, ...all }) {
  const line = (name, row) => `${name}  공급가 ${comma(row.supply)}  부가세 ${comma(row.vat)}  합계 ${comma(row.total)}\n`;
  return quotes.map((row) => line(row.number, row)).join("") + line(`모두 ${quotes.length}건`, all);
}
return { summarize, printSummary };
})();

// main.mjs
const $0_main = (() => {
const { readFileSync } = process.getBuiltinModule("node:fs");
const { parseArgs } = process.getBuiltinModule("node:util");
const { InputError, readQuote } = $0_input;
const { render } = $1_render;
const { printSummary, summarize } = $8_summary;

const VERSION = "1.4.2";

function load(path) {
  try {
    return readQuote(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof InputError) throw new InputError(`${path}\n${error.message}`);
    throw new InputError(`${path}: 읽을 수 없습니다. ${error.message}`);
  }
}

function main(argv) {
  const { values, positionals: [command, ...paths] } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      format: { type: "string", default: "txt" },
      lang: { type: "string", default: "ko" },
      json: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.version) return `${VERSION}\n`;
  if (command === "render" && paths.length === 1) return render(load(paths[0]), values);
  if (command === "summary" && paths.length) {
    const summary = summarize(paths.map(load));
    return values.json ? `${JSON.stringify(summary)}\n` : printSummary(summary);
  }
  throw new InputError("쓰는 법: render <견적 파일> [--format txt|html|csv|short] [--lang ko|en] 또는 summary <견적 파일>...");
}

try {
  process.stdout.write(main(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
return {  };
})();
