import { comma } from "./money.mjs";
import { totalsOf } from "./totals.mjs";

/** 영업팀이 여러 견적을 한꺼번에 볼 때 쓴다. */
export function summarize(quotes) {
  const rows = quotes.map((quote) => {
    const { goods, shipping, vat } = totalsOf(quote);
    const supply = goods + shipping;
    return { number: quote.number, supply, vat, total: supply + vat };
  });
  const add = (name) => rows.reduce((sum, row) => sum + row[name], 0);
  return { quotes: rows, supply: add("supply"), vat: add("vat"), total: add("total") };
}

export function printSummary({ quotes, ...all }) {
  const line = (name, row) => `${name}  공급가 ${comma(row.supply)}  부가세 ${comma(row.vat)}  합계 ${comma(row.total)}\n`;
  return quotes.map((row) => line(row.number, row)).join("") + line(`모두 ${quotes.length}건`, all);
}
