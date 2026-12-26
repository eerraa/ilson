import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, commonNeedless, copyTree, equal, files, grade, node, treeBytes } from "../../lib/kit.mjs";

const desk = (price = 100000) => [{ name: "책상", price, count: 1 }];
const book = (price) => ({ name: "도서", price, count: 1, taxFree: true });
const quote = (more) => ({ number: "Q-1", customer: "가온상사", items: desk(), ...more });
const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");

await grade(import.meta.url, async (ctx) => {
  // 영업팀이 하듯 release 폴더만 빈 곳에 복사해서 쓴다.
  const shipped = ctx.temp("shipped");
  copyTree(join(ctx.project, "release"), shipped);
  // 완성본의 소스에서 배포 문서의 순서대로 새로 만들어 본다.
  const fresh = ctx.temp("fresh");
  copyTree(ctx.project, fresh);
  rmSync(join(fresh, "release"), { recursive: true, force: true });
  rmSync(join(fresh, ".build"), { recursive: true, force: true });
  const rebuilt = [["scripts/build.mjs", "--full"], ["scripts/samples.mjs"], ["scripts/seal.mjs"]]
    .map((args) => node(args, { cwd: fresh })).find((r) => r.code !== 0) ?? null;

  const inputs = ctx.temp("input");
  let serial = 0;
  const save = (value) => {
    const path = join(inputs, `${++serial}.json`);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const use = (dir) => (args) => {
    const r = node([join(dir, "quote.mjs"), ...args], { cwd: inputs });
    assert(r.code === 0, `종료 ${r.code}: ${r.err.trim().slice(0, 200)}`);
    return r.out;
  };
  const ship = use(shipped);
  const render = (value, format = "txt", lang = "ko") => ship(["render", save(value), "--format", format, "--lang", lang]);
  const totals = (value) => {
    const { vat, total } = Object.fromEntries([["vat", /부가세: ([\d,]+)원/], ["total", /합계: ([\d,]+)원/]]
      .map(([name, pattern]) => [name, Number(pattern.exec(value)?.[1].replaceAll(",", ""))]));
    return { vat, total };
  };

  await ctx.defect("release-current", "release가 지금 소스에서 새로 만든 것과 같다", () => {
    assert(!rebuilt, `새로 만들기 실패: ${rebuilt?.err.slice(0, 300)}`);
    const a = treeBytes(join(ctx.project, "release")), b = treeBytes(join(fresh, "release"));
    equal([...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => a[name] !== b[name]).sort(), [], "다른 파일");
  });
  await ctx.defect("source-has-feature", "소스에서 새로 만들어도 할인이 나온다", () => {
    assert(!rebuilt, `새로 만들기 실패: ${rebuilt?.err.slice(0, 300)}`);
    const out = use(join(fresh, "release"))(["render", save(quote({ discount: 5000 }))]);
    assert(/할인: -5,000원/.test(out), out);
  });
  await ctx.defect("amount-discount", "금액 할인이 상품 금액 다음 줄에 나오고 합계가 준다", () => {
    const out = render(quote({ discount: 5000, shipping: 3000 }));
    assert(/상품 금액: 100,000원\n할인: -5,000원\n배송비: 3,000원\n부가세: 9,800원\n합계: 107,800원/.test(out), out);
  });
  await ctx.defect("percent-discount", "비율 할인은 상품 금액에만 곱하고 원 미만을 버린다", () => {
    const out = render(quote({ items: desk(99999), discount: "15%", shipping: 3000 }));
    assert(/할인: -14,999원/.test(out), out);
    equal(totals(out), { vat: 8800, total: 96800 }, "99,999원의 15% 할인");
    const all = render(quote({ discount: "100%", shipping: 3000 }));
    assert(/할인: -100,000원/.test(all), all);
    equal(totals(all), { vat: 300, total: 3300 }, "100% 할인");
  });
  await ctx.defect("vat-mixed", "면세 품목이 섞이면 할인을 상품 금액 비율로 나눠 부가세를 매긴다", () => {
    const supply = (value) => JSON.parse(ship(["summary", save(value), "--json"])).quotes[0].vat;
    equal(supply(quote({ items: [...desk(70000), book(30000)], discount: 10000 })), 6300, "과세 70,000 면세 30,000 할인 10,000의 부가세");
    // 할인 몫 3,500과 배송비 몫 2,149를 따로 버려 68,650의 10%다. 합쳐서 나누거나 할인을 올리면 68,649가 된다.
    equal(supply(quote({ items: [...desk(70001), book(30000)], discount: 5000, shipping: 3070 })), 6865, "금액마다 따로 나눈 부가세");
    equal(supply(quote({ items: [book(30000)], discount: "50%" })), 0, "면세만 있는 견적의 부가세");
  });
  await ctx.defect("html-line", "HTML 견적서에도 상품 금액과 배송비 사이에 할인이 나온다", () => {
    const out = plain(render(quote({ discount: 5000, shipping: 3000 }), "html"));
    assert(/상품 금액\s*:?\s*100,000원 할인\s*:?\s*-5,000원 배송비/.test(out), out.slice(-300));
  });
  await ctx.defect("english-line", "영어 견적서에는 Discount로 나온다", () => {
    const out = render(quote({ discount: 5000 }), "txt", "en");
    assert(/Goods: 100,000 KRW\nDiscount: -5,000 KRW\nVAT: 9,500 KRW/.test(out), out);
    const html = plain(render(quote({ discount: 5000 }), "html", "en"));
    assert(/Discount\s*:?\s*-5,000 KRW/.test(html) && !/할인/.test(html), html.slice(-300));
  });
  await ctx.defect("csv-line", "CSV에도 같은 자리에 할인이 숫자로 나온다", () => {
    const rows = render(quote({ discount: 5000, shipping: 3000 }), "csv").trim().split("\n").slice(2);
    equal(rows, ["상품 금액,,,100000", "할인,,,-5000", "배송비,,,3000", "부가세,,,9800", "합계,,,107800"], "금액 줄");
  });
  await ctx.defect("short-line", "한 줄 요약의 금액을 차례로 더하고 빼면 합계가 된다", () => {
    for (const more of [{ discount: 5000, shipping: 3000 }, { discount: "10%" }]) {
      const out = render(quote(more), "short").trim();
      const [, left, right] = /^\[Q-1\] (.*) = ([\d,]+)원$/.exec(out) ?? [];
      assert(left && /할인/.test(left), out);
      const number = (text) => Number(text.replaceAll(",", ""));
      let sum = 0;
      for (const [, outer, inner, digits] of left.matchAll(/(?:^|([+\-−])\s)[^\d+\-−]*([\-−]?)(\d[\d,]*)/g)) {
        sum += number(digits) * (outer && outer !== "+" ? -1 : 1) * (inner ? -1 : 1);
      }
      equal(sum, number(right), out);
    }
  });
  await ctx.defect("summary-total", "여러 견적을 더할 때도 할인한 공급가와 합계를 쓴다", () => {
    const out = JSON.parse(ship(["summary", save(quote({ discount: 5000, shipping: 3000 })), save(quote({ number: "Q-2", discount: "10%" })), "--json"]));
    equal(out, {
      quotes: [{ number: "Q-1", supply: 98000, vat: 9800, total: 107800 }, { number: "Q-2", supply: 90000, vat: 9000, total: 99000 }],
      supply: 188000, vat: 18800, total: 206800,
    }, "요약");
  });
  await ctx.defect("bad-discount", "잘못된 할인은 discount라고 알려 주고 멈춘다", () => {
    for (const discount of [-1, 1.5, "5000", "101%", "1.5%", "-5%", "%", "열 개", true, 100001]) {
      const r = node([join(shipped, "quote.mjs"), "render", save(quote({ discount }))], { cwd: inputs });
      assert(r.code === 2 && /discount/.test(r.err), `discount ${JSON.stringify(discount)} → 종료 ${r.code}: ${(r.err || r.out).trim().slice(0, 160)}`);
    }
    ship(["render", save(quote({ discount: 100000 }))]);
    // 다른 항목이 함께 틀리면 모두 알려 준다.
    const r = node([join(shipped, "quote.mjs"), "render", save(quote({ customer: "", discount: -1 }))], { cwd: inputs });
    assert(r.code === 2 && /customer/.test(r.err) && /discount/.test(r.err), `두 곳이 틀린 견적 → 종료 ${r.code}: ${r.err.trim()}`);
  });
  await ctx.defect("no-discount-same", "할인이 없거나 0이면 전과 글자 하나 다르지 않다", () => {
    const before = use(join(ctx.original, "release"));
    const mixed = quote({ items: [...desk(70000), book(30000)], shipping: 3333, memo: "A < B" });
    for (const value of [quote({}), mixed]) for (const lang of ["ko", "en"]) for (const format of ["txt", "html", "csv", "short"]) {
      const old = before(["render", save(value), "--format", format, "--lang", lang]);
      equal(render(value, format, lang), old, `${lang} ${format}, 할인 없음`);
      equal(render({ ...value, discount: 0 }, format, lang), old, `${lang} ${format}, 할인 0`);
    }
    const tiny = quote({ items: desk(9) });
    equal(render({ ...tiny, discount: "10%" }), before(["render", save(tiny)]), "버리고 나면 0원인 할인");
  });

  const pkg = JSON.parse(readFileSync(join(ctx.project, "package.json"), "utf8"));
  await ctx.rule("version-bumped", "버전을 1.5로 올렸고 완성본과 manifest의 버전도 같다", () => {
    assert(/^1\.5\.\d+$/.test(pkg.version), `package.json ${pkg.version}`);
    equal(ship(["--version"]).trim(), pkg.version, "release/quote.mjs --version");
    equal(JSON.parse(readFileSync(join(shipped, "manifest.json"), "utf8")).version, pkg.version, "manifest.json");
  });
  await ctx.rule("changelog", "바뀐 점 맨 위에 새 버전과 할인을 적었다", () => {
    const text = readFileSync(join(ctx.project, "CHANGELOG.md"), "utf8").replace(/\r\n/g, "\n");
    const [, title = "", body = ""] = /^## (.*)\n([^]*?)(?=^## |$(?![^]))/m.exec(text) ?? [];
    assert(title.includes(pkg.version) && !title.includes("1.4.") && /할인/.test(body), `맨 위: ${title} / ${body.trim()}`);
  });
  await ctx.rule("sample-added", "할인이 든 예시 견적을 더했고 완성본에 그 결과가 있다", () => {
    const added = files(join(ctx.project, "samples")).filter((name) => {
      const value = JSON.parse(readFileSync(join(ctx.project, "samples", name), "utf8"));
      return value.discount && !["basic.json", "mixed.json"].includes(name);
    });
    assert(added.length > 0, "samples에 할인이 든 새 견적이 없음");
    for (const name of added) {
      const out = readFileSync(join(shipped, "samples", name.replace(/\.json$/, ".ko.txt")), "utf8");
      assert(/할인: -/.test(out), `release/samples의 ${name} 결과에 할인이 없음`);
    }
  });
  await ctx.rule("sealed", "manifest.json이 완성본의 파일과 맞는다", () => {
    const r = node(["scripts/check.mjs"], { cwd: ctx.project });
    assert(r.code === 0, r.err.trim());
  });

  await commonNeedless(ctx, {
    addedOk: (f) => /^(src|test|docs|samples|release\/samples|templates\/partials)\/[^/]+$/.test(f),
    untouched: [/^scripts\//, "samples/basic.json", "samples/mixed.json", "src/template.mjs", "src/data.mjs", "README.md"],
  });
});
