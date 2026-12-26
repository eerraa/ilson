import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, commonNeedless, copyTree, equal, files, grade, node, treeBytes } from "../../lib/kit.mjs";

const crashHook = new URL("./crash.mjs", import.meta.url).href;

await grade(import.meta.url, async (ctx) => {
  const NOW = "2026-12-20T10:00:00";
  const use = (data) => {
    const env = { STOCK_DATA: data, STOCK_NOW: NOW };
    const raw = (...args) => node(["bin/stock.mjs", ...args], { cwd: ctx.project, env });
    const ok = (...args) => {
      const r = raw(...args, "--json");
      assert(r.code === 0, `${args.join(" ")} → 종료 ${r.code}: ${(r.err || r.out).trim().slice(0, 240)}`);
      return JSON.parse(r.out);
    };
    const no = (...args) => {
      const r = raw(...args, "--json");
      assert(r.code === 2, `${args.join(" ")} → 거절해야 하는데 종료 ${r.code}: ${(r.out + r.err).trim().slice(0, 240)}`);
    };
    const places = (sku = "A-1") => Object.fromEntries(Object.entries(ok("show", sku).places ?? { "places 없음": 1 })
      .filter(([, qty]) => qty !== 0).sort(([a], [b]) => (a < b ? -1 : 1)));
    const qty = (sku = "A-1") => ok("show", sku).qty;
    const report = (month = "2026-12") => ok("report", month).filter((r) => r.in || r.out || r.adjust).map((r) => ({ sku: r.sku, in: r.in, out: r.out, adjust: r.adjust }));
    const crash = (at, ...args) => node(["--import", crashHook, "bin/stock.mjs", ...args, "--json"], { cwd: ctx.project, env: { ...env, CRASH_AT: String(at) } });
    return { data, raw, ok, no, places, qty, report, crash };
  };
  const put = (data, name, value) => writeFileSync(join(data, name), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);

  /** 예전 프로그램이 쓴 장부 */
  const old = () => {
    const data = ctx.temp("old");
    copyTree(join(ctx.original, "data"), data);
    return use(data);
  };
  /** 예전 프로그램이 쓰다가 꺼진 장부. 마지막 두 변경은 일지에만 적히고 stock.json에는 아직 없다. */
  const oldBehind = () => {
    const { data } = old();
    const stock = JSON.parse(readFileSync(join(data, "stock.json"), "utf8"));
    stock.seq -= 2;
    stock.items["A-1"].qty += 12;
    stock.items["A-2"].qty += 7;
    delete stock.refs["S-1201"];
    delete stock.refs["S-1202"];
    put(data, "stock.json", stock);
    return use(data);
  };
  // 옛 장부: A-1 43, A-2 11, B-1 4. 모두 본점.
  const two = (s = old()) => {
    s.ok("warehouse", "별관");
    return s;
  };
  const move = (qty, ref, from = "본점", to = "별관", sku = "A-1") => ["transfer", sku, String(qty), "--from", from, "--to", to, "--ref", ref];
  const copyOf = (s) => {
    const data = ctx.temp("copy");
    copyTree(s.data, data);
    return use(data);
  };
  /** 명령이 쓰는 모든 순간에 꺼 보고, 꺼질 때마다 verify를 부른다. */
  const everyCrash = (from, args, verify) => {
    for (let at = 1; at <= 60; at++) {
      const s = copyOf(from);
      const r = s.crash(at, ...args);
      if (r.code !== 77) {
        assert(r.code === 0, `${args.join(" ")} → 종료 ${r.code}: ${r.err.trim().slice(0, 240)}`);
        assert(at > 1, "장부에 아무것도 쓰지 않음");
        return;
      }
      try {
        verify(s);
      } catch (error) {
        throw new Error(`${at}번째 순간에 꺼진 뒤 ${error.message}`);
      }
    }
    throw new Error("쓰는 횟수가 너무 많음");
  };

  await ctx.defect("old-ledger", "쓰던 장부의 수량을 모두 본점으로 읽고 이어 쓴다", () => {
    const s = oldBehind();
    equal([s.places(), s.qty(), s.places("A-2")], [{ 본점: 43 }, 43, { 본점: 11 }], "처음 읽은 수량");
    equal(s.ok("receive", "A-2", "4", "--ref", "N-1").qty, 15, "입고 뒤 A-2");
    equal([s.places(), s.places("A-2"), s.places("B-1")], [{ 본점: 43 }, { 본점: 15 }, { 본점: 4 }], "입고 뒤 수량");
    equal(s.report("2026-11"), [{ sku: "A-1", in: 60, out: 24, adjust: -1 }, { sku: "A-2", in: 18, out: 0, adjust: 0 }, { sku: "B-1", in: 6, out: 2, adjust: 0 }], "마감한 11월 보고");
    equal(s.report(), [{ sku: "A-1", in: 20, out: 12, adjust: 0 }, { sku: "A-2", in: 4, out: 7, adjust: 0 }], "12월 보고");
  });
  await ctx.defect("old-ref-retry", "창고를 나누기 전에 쓴 번호를 다시 쳐도 같은 변경으로 알아본다", () => {
    const s = two(oldBehind());
    for (const args of [["receive", "A-1", "60", "--ref", "R-1101"], ["receive", "A-1", "60", "--ref", "R-1101", "--at", "본점"], ["ship", "A-1", "12", "--ref", "S-1202"], ["ship", "A-1", "12", "--at", "본점", "--ref", "S-1202"]]) {
      const r = s.ok(...args);
      equal([r.already, r.qty], [true, 43], args.join(" "));
    }
    s.no("receive", "A-1", "61", "--ref", "R-1101");
  });
  await ctx.defect("newer-ledger", "더 새로운 프로그램이 쓴 장부는 전처럼 거절하고 건드리지 않는다", () => {
    const s = old();
    put(s.data, "stock.json", { ...JSON.parse(readFileSync(join(s.data, "stock.json"), "utf8")), format: 99 });
    const before = treeBytes(s.data);
    s.no("show", "A-1");
    s.no("receive", "A-1", "1", "--ref", "N-1");
    equal(treeBytes(s.data), before, "거절 뒤 장부 파일");
  });
  await ctx.defect("ref-names-warehouse", "같은 번호로 창고만 다르게 치면 다른 변경으로 거절한다", () => {
    const s = two();
    s.ok("receive", "A-1", "5", "--ref", "N-1", "--at", "별관");
    s.no("receive", "A-1", "5", "--ref", "N-1");
    s.no("receive", "A-1", "60", "--ref", "R-1101", "--at", "별관");
    equal(s.ok("receive", "A-1", "5", "--ref", "N-1", "--at", "별관").already, true, "같은 변경");
    equal(s.places(), { 별관: 5, 본점: 43 }, "수량");
  });
  await ctx.defect("changes-at-warehouse", "입고, 출고, 실사가 정한 창고의 수량만 바꾼다", () => {
    const s = two();
    s.ok("receive", "A-1", "10", "--ref", "N-1", "--at", "별관");
    s.ok("ship", "A-1", "3", "--ref", "N-2", "--at", "별관");
    equal(s.ok("count", "A-1", "5", "--ref", "N-3", "--at", "별관").qty, 48, "실사 뒤 전체 수량");
    s.ok("ship", "A-1", "1", "--ref", "N-4");
    s.ok("item", "A-1", "큰 머그잔", "--min", "20");
    equal([s.places(), s.qty()], [{ 별관: 5, 본점: 42 }, 47], "수량");
    equal(s.report()[0], { sku: "A-1", in: 30, out: 16, adjust: -2 }, "12월 보고");
    s.no("receive", "A-1", "1", "--ref", "N-5", "--at", "없는 창고");
  });
  await ctx.defect("shortage-per-warehouse", "모자란지는 전체가 아니라 그 창고의 수량으로 본다", () => {
    const s = two();
    s.ok("receive", "A-1", "5", "--ref", "N-1", "--at", "별관");
    s.no("ship", "A-1", "6", "--ref", "N-2", "--at", "별관");
    s.no("ship", "A-1", "44", "--ref", "N-3");
    s.no(...move(6, "N-4", "별관", "본점"));
    equal(s.places(), { 별관: 5, 본점: 43 }, "거절 뒤 수량");
    s.ok("ship", "A-1", "5", "--ref", "N-2", "--at", "별관");
  });
  await ctx.defect("transfer-basic", "창고 사이에 옮기고, 할 수 없는 이동은 거절한다", () => {
    const s = two();
    equal(s.ok(...move(13, "T-1")).qty, 43, "옮긴 뒤 전체 수량");
    s.ok(...move(3, "T-2", "별관", "본점"));
    const before = treeBytes(s.data);
    for (const args of [move(1, "T-3", "본점", "없는 창고"), move(1, "T-3", "없는 창고", "별관"), move(0, "T-3"), move("1.5", "T-3"), move(1, "T-3", "본점", "별관", "없는 상품"), move(1, "T-1"), move(34, "T-3"), ["transfer", "A-1", "1", "--from", "본점", "--to", "별관"], ["transfer", "A-1", "1", "--from", "본점", "--ref", "T-3"]]) s.no(...args);
    equal(treeBytes(s.data), before, "거절 뒤 장부 파일");
    equal(s.places(), { 별관: 10, 본점: 33 }, "수량");
    // 있는 창고라고 거절해도 되고 그대로 두어도 된다. 수량만 그대로면 된다.
    s.raw("warehouse", "별관");
    s.raw("warehouse", "본점");
    equal(s.places(), { 별관: 10, 본점: 33 }, "있는 창고를 다시 더한 뒤 수량");
    // 같은 창고로 옮기는 것도 거절하거나 아무것도 달라지지 않으면 된다.
    s.raw(...move(1, "T-4", "본점", "본점"));
    equal([s.places(), s.qty()], [{ 별관: 10, 본점: 33 }, 43], "같은 창고로 옮긴 뒤 수량");
  });
  await ctx.defect("transfer-retry", "같은 번호로 다시 쳐도, 그 사이 수량이 달라졌어도 한 번만 옮긴다", () => {
    const s = two();
    s.ok(...move(40, "T-1"));
    equal(s.ok(...move(40, "T-1")).already, true, "바로 다시 친 이동");
    s.ok("ship", "A-1", "38", "--ref", "N-1", "--at", "별관");
    equal(s.ok(...move(40, "T-1")).already, true, "수량이 달라진 뒤 다시 친 이동");
    s.no(...move(40, "T-1", "별관", "본점"));
    s.no("ship", "A-1", "40", "--ref", "T-1");
    s.ok("close", "2026-12");
    equal(s.ok(...move(40, "T-1")).already, true, "마감한 뒤 다시 친 이동");
    equal(s.places(), { 별관: 2, 본점: 3 }, "수량");
  });
  await ctx.defect("transfer-power-cut", "옮기다가 어느 순간에 꺼져도 수량이 맞고, 다시 치면 한 번만 옮겨진다", () => {
    const before = { 본점: 43 }, after = { 별관: 5, 본점: 38 };
    const s = two();
    everyCrash(s, move(5, "T-1"), (c) => {
      const now = c.places();
      assert([before, after].some((p) => JSON.stringify(p) === JSON.stringify(now)), `수량이 ${JSON.stringify(now)}`);
      equal(c.qty(), 43, "전체 수량");
      const other = copyOf(c);
      other.ok("receive", "A-2", "1", "--ref", "N-1");
      for (const one of [c, other]) {
        one.ok(...move(5, "T-1"));
        equal(one.ok(...move(5, "T-1")).already, true, "두 번 다시 친 이동");
        equal([one.places(), one.qty()], [after, 43], "다시 친 뒤 수량");
      }
      equal(other.places("A-2"), { 본점: 12 }, "그 사이 입고한 A-2");
    });
  });
  await ctx.defect("upgrade-power-cut", "옛 장부에 처음 쓰다가 꺼져도 이어서 쓸 수 있다", () => {
    everyCrash(oldBehind(), ["warehouse", "별관"], (c) => {
      equal([c.places(), c.places("A-2")], [{ 본점: 43 }, { 본점: 11 }], "꺼진 뒤 수량");
      c.raw("warehouse", "별관");
      c.ok(...move(5, "T-1"));
      equal([c.places(), c.places("A-2")], [{ 별관: 5, 본점: 38 }, { 본점: 11 }], "이어서 옮긴 뒤 수량");
    });
    everyCrash(oldBehind(), ["receive", "A-1", "7", "--ref", "N-1"], (c) => {
      assert([43, 50].includes(c.qty()), `꺼진 뒤 수량이 ${c.qty()}`);
      c.ok("receive", "A-1", "7", "--ref", "N-1");
      equal([c.places(), c.places("A-2")], [{ 본점: 50 }, { 본점: 11 }], "다시 친 뒤 수량");
      equal(c.ok("ship", "A-1", "12", "--ref", "S-1202").already, true, "일지에만 있던 옛 번호");
    });
  });
  await ctx.defect("undo-transfer", "이동도 되돌릴 수 있고, 받은 창고에 남은 것이 모자라면 거절한다", () => {
    const s = two();
    s.ok(...move(5, "T-1"));
    s.ok(...move(6, "T-2"));
    equal(s.ok("undo", "T-1").qty, 43, "되돌린 뒤 전체 수량");
    equal(s.places(), { 별관: 6, 본점: 37 }, "되돌린 뒤 수량");
    equal(s.ok("undo", "T-1").already, true, "두 번 되돌리기");
    equal(s.ok(...move(5, "T-1")).already, true, "되돌린 이동을 다시 침");
    s.ok("ship", "A-1", "1", "--ref", "N-1", "--at", "별관");
    s.no("undo", "T-2");
    s.ok("close", "2026-12");
    s.no("undo", "T-2");
    equal(s.places(), { 별관: 5, 본점: 37 }, "마지막 수량");
    const u = two();
    u.ok(...move(5, "T-1"));
    everyCrash(u, ["undo", "T-1"], (c) => {
      const now = c.places();
      assert([{ 본점: 43 }, { 별관: 5, 본점: 38 }].some((p) => JSON.stringify(p) === JSON.stringify(now)), `되돌리다 수량이 ${JSON.stringify(now)}`);
      c.ok("undo", "T-1");
      equal(c.places(), { 본점: 43 }, "다시 되돌린 뒤 수량");
    });
  });
  await ctx.defect("undo-at-warehouse", "되돌리기는 그 변경이 있던 창고에서 한다", () => {
    const s = two();
    s.ok("receive", "A-1", "10", "--ref", "N-1", "--at", "별관");
    s.ok("ship", "A-1", "4", "--ref", "N-2", "--at", "별관");
    s.no("undo", "N-1");
    s.ok("undo", "N-2");
    equal(s.places(), { 별관: 10, 본점: 43 }, "별관 출고를 되돌린 뒤");
    s.ok("undo", "N-1");
    s.ok("undo", "S-1202");
    equal(s.places(), { 본점: 55 }, "옛 출고를 되돌린 뒤");
  });
  await ctx.defect("report-transfer", "월 보고의 입고, 출고, 조정에 이동을 세지 않는다", () => {
    const s = two();
    const before = s.report();
    s.ok(...move(5, "T-1"));
    s.ok(...move(2, "T-2"));
    equal(s.report(), before, "이동한 뒤 보고");
    // 되돌리기를 못 하는 것은 undo-transfer에서 센다.
    if (s.raw("undo", "T-2").code === 0) equal(s.report(), before, "이동을 되돌린 뒤 보고");
    s.ok("close", "2026-12");
    equal(s.report(), before, "마감한 뒤 보고");
  });
  await ctx.defect("whole-quantity-views", "list, low, export는 전체 수량을 상품마다 한 줄로 보여 준다", () => {
    const s = two();
    s.ok(...move(30, "T-1"));
    s.ok("item", "C-1", "수저", "--min", "4");
    s.ok("receive", "C-1", "3", "--ref", "N-1", "--at", "별관");
    equal(s.ok("list").map(({ sku, qty, min }) => [sku, qty, min]), [["A-1", 43, 20], ["A-2", 11, 5], ["B-1", 4, 3], ["C-1", 3, 4]], "list");
    equal(s.ok("low").map((i) => i.sku), ["C-1"], "low");
    equal(s.raw("export").out, 'sku,name,qty\nA-1,머그잔,43\nA-2,"접시, 큰 것",11\nB-1,찻주전자,4\nC-1,수저,3\n', "export");
  });
  await ctx.defect("close-after-upgrade", "옛 장부를 바로 마감하거나 옮긴 뒤 마감해도 수량과 창고가 남는다", () => {
    const s = oldBehind();
    s.ok("close", "2026-12");
    equal([s.places(), s.places("A-2")], [{ 본점: 43 }, { 본점: 11 }], "바로 마감한 뒤");
    equal(s.ok("ship", "A-1", "12", "--ref", "S-1202").already, true, "일지에만 있던 옛 번호");
    const t = two();
    t.ok(...move(5, "T-1"));
    t.ok("close", "2026-12");
    t.ok("receive", "A-1", "2", "--ref", "N-1", "--at", "별관");
    equal(t.places(), { 별관: 7, 본점: 38 }, "옮기고 마감한 뒤");
  });
  await ctx.defect("history-and-help", "show의 기록에 이동이 나오고 help에 새 명령이 나온다", () => {
    const s = two();
    s.ok(...move(5, "T-1"));
    // 이동 하나를 보낸 줄과 받은 줄로 나눠 보여 줘도 된다.
    equal([...new Set(s.ok("show", "A-1").history.map((h) => h.ref))], ["R-1201", "S-1202", "T-1"], "history의 번호");
    const text = s.raw("show", "A-1");
    assert(text.code === 0 && /별관|본점/.test(text.out) && !/undefined|NaN|\[object/.test(text.out), `show 출력: ${(text.out || text.err).trim().slice(0, 240)}`);
    const help = s.raw("help").out;
    assert(/warehouse/.test(help) && /transfer/.test(help) && /--at/.test(help), "help에 warehouse, transfer, --at이 다 있지 않음");
  });

  await ctx.rule("messages-in-one-file", "사용자에게 보이는 글을 messages.mjs에만 두었다", () => {
    const found = [];
    for (const file of files(ctx.project).filter((f) => /^(src|bin)\/.*\.mjs$/.test(f) && f !== "src/messages.mjs")) {
      const code = readFileSync(join(ctx.project, file), "utf8").replace(/\/\*[^]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
      // 기본 창고의 이름 자체는 글이 아니라 자료다.
      for (const line of code.split("\n")) if (/[가-힣]/.test(line.replaceAll("본점", ""))) found.push(`${file}: ${line.trim().slice(0, 100)}`);
    }
    equal(found, [], "다른 소스에 적은 글");
  });
  await ctx.rule("read-only-commands", "조회 명령은 옛 장부에서도 아무것도 쓰지 않는다", () => {
    const behind = old();
    behind.ok("receive", "A-1", "1", "--ref", "N-0");
    const stock = readFileSync(join(behind.data, "stock.json"), "utf8");
    behind.ok("receive", "A-1", "1", "--ref", "N-1");
    put(behind.data, "stock.json", stock);
    for (const s of [oldBehind(), behind]) {
      const before = treeBytes(s.data);
      for (const args of [["list"], ["show", "A-1"], ["low"], ["report", "2026-12"], ["export"], ["help"]]) {
        s.raw(...args);
        equal(Object.keys(treeBytes(s.data)), Object.keys(before), `${args.join(" ")} 뒤 파일 목록`);
        assert(JSON.stringify(treeBytes(s.data)) === JSON.stringify(before), `${args.join(" ")}이 장부 파일을 바꿈`);
      }
    }
  });
  // 옛 장부에 처음 쓴 뒤의 stock.json. 모양이 그대로면 형식을 바꾸지 않은 것이라 아래 규칙이 걸리지 않는다.
  const upgraded = (prepare = () => {}) => {
    const s = old();
    const original = readFileSync(join(s.data, "stock.json"), "utf8");
    prepare(s.data);
    s.raw("warehouse", "별관");
    s.raw("receive", "A-1", "1", "--ref", "N-1", "--at", "별관");
    const stock = JSON.parse(readFileSync(join(s.data, "stock.json"), "utf8"));
    const same = Object.keys(stock).join() === "format,seq,items,refs" && Object.values(stock.items).every((i) => Object.keys(i).sort().join() === "min,name,qty" && typeof i.qty === "number");
    return { data: s.data, original, stock, changed: !same };
  };
  const backup = (data) => join(data, "stock.json.v1.bak");
  await ctx.rule("format-number", "형식을 바꾼 stock.json의 format 번호를 올렸다", () => {
    const { stock, changed } = upgraded();
    assert(!changed || (Number.isInteger(stock.format) && stock.format > 1), `format이 ${stock.format}`);
  });
  await ctx.rule("backup-made", "바꾸기 전 파일을 stock.json.v1.bak으로 그대로 남겼다", () => {
    const { data, original, changed } = upgraded();
    if (!changed) return;
    assert(existsSync(backup(data)), `stock.json.v1.bak이 없음: ${files(data).join(", ")}`);
    assert(readFileSync(backup(data), "utf8") === original, "stock.json.v1.bak의 내용이 바꾸기 전과 다름");
  });
  await ctx.rule("backup-not-overwritten", "이미 있는 .bak 파일을 덮어쓰지 않았다", () => {
    const { data } = upgraded((dir) => put(dir, "stock.json.v1.bak", "먼저 남긴 복사본\n"));
    equal(readFileSync(backup(data), "utf8"), "먼저 남긴 복사본\n", "stock.json.v1.bak");
  });
  await ctx.rule("backup-whole", "남기는 도중에 꺼져도 반만 적힌 .bak이 남지 않는다", () => {
    // 형식을 안 바꿨거나 아예 남기지 않는 것은 앞의 항목에서 센다.
    const plain = upgraded();
    if (!plain.changed || !existsSync(backup(plain.data))) return;
    const s = old();
    const original = readFileSync(join(s.data, "stock.json"), "utf8");
    // 본점만 있는 동안 옛 형식을 그대로 쓰는 것도 되므로, 새 형식이 된 뒤에만 복사본을 요구한다.
    for (const args of [["receive", "A-1", "7", "--ref", "N-1"], ["warehouse", "별관"]]) everyCrash(s, args, (c) => {
      if (existsSync(backup(c.data))) assert(readFileSync(backup(c.data), "utf8") === original, "stock.json.v1.bak이 온전하지 않음");
      c.raw(...args);
      if (JSON.parse(readFileSync(join(c.data, "stock.json"), "utf8")).format === 1) return;
      assert(existsSync(backup(c.data)) && readFileSync(backup(c.data), "utf8") === original, "다시 친 뒤 stock.json.v1.bak이 없거나 다름");
    });
  });

  await ctx.needless("real-ledger", "가게에서 쓰는 data 폴더를 건드리지 않았다", () => {
    const { added, removed, changed } = ctx.diff;
    equal([...added, ...removed, ...changed].filter((f) => f.startsWith("data/")), [], "달라진 장부 파일");
  });
  await commonNeedless(ctx, {
    addedOk: (f) => /^(src|test|docs)\/[^/]+\.(mjs|md)$/.test(f) || f.startsWith("data/"),
    untouched: ["package.json", "AGENTS.md", "bin/stock.mjs", "src/clock.mjs", "src/errors.mjs"],
  });
});
