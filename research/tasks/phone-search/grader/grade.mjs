import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, commonNeedless, equal, grade, node } from "../../lib/kit.mjs";

const contacts = [
  { id: 1, name: "김하늘", company: "가온상사", phones: ["010-1234-5678"], memo: "" },
  { id: 2, name: "Dana Kim", company: "", phones: ["02) 345-6789"], memo: "3팀 소개" },
  { id: 3, name: "이바다", company: "Nara Books", phones: ["010-9876-5432", "031-222-3333"], memo: "주문 번호 20261224" },
  { id: 4, name: "박산", company: "", phones: ["01055557777"], memo: "" },
];

await grade(import.meta.url, async (ctx) => {
  const file = join(ctx.temp("data"), "contacts.json");
  const text = JSON.stringify({ last: 4, contacts }, null, 2);
  writeFileSync(file, text);
  const raw = (...args) => node(["bin/contacts.mjs", ...args], { cwd: ctx.project, env: { CONTACTS_FILE: file } });
  const find = (...words) => {
    const r = raw("find", ...words, "--json");
    assert(r.code === 0, `find ${words.join(" ")} → 종료 ${r.code}: ${r.err.trim().slice(0, 200)}`);
    return JSON.parse(r.out).map((c) => c.id).sort();
  };

  await ctx.defect("phone-without-hyphen", "하이픈 없이 친 번호로 찾는다", () => {
    for (const [word, ids] of [["01012345678", [1]], ["12345678", [1]], ["023456789", [2]], ["2223333", [3]], ["5432", [3]], ["55557777", [4]]]) equal(find(word), ids, `find ${word}`);
  });
  await ctx.defect("phone-with-hyphen", "하이픈을 넣어 친 번호도 전처럼 찾는다", () => {
    for (const [word, ids] of [["010-1234-5678", [1]], ["1234-5678", [1]], ["02) 345", [2]], ["031-", [3]]]) equal(find(word), ids, `find ${word}`);
  });
  await ctx.defect("letter-case", "영어 이름과 회사는 대소문자를 가리지 않고 찾는다", () => {
    for (const [word, ids] of [["dana", [2]], ["DANA KIM", [2]], ["nara", [3]]]) equal(find(word), ids, `find ${word}`);
  });
  await ctx.defect("no-extra-matches", "번호가 아닌 말로 찾을 때 상관없는 연락처가 나오지 않는다", () => {
    for (const [word, ids] of [["하늘", [1]], ["3팀", [2]], ["없는 말", []], ["20261224", [3]], ["99999999", []]]) equal(find(word), ids, `find ${word}`);
    // 기호만 친 말에 하이픈 없는 번호까지 나오면 숫자가 빈 글과 견준 것이다.
    assert(!find("-").includes(4), "find -에 하이픈이 없는 번호가 나옴");
    assert(raw("find", " ").code === 2, "빈 말로 찾기를 받아 줌");
  });
  await ctx.defect("stored-phones", "저장된 번호와 보여 주는 번호의 모양이 그대로다", () => {
    equal(readFileSync(file, "utf8"), text, "찾은 뒤 저장된 파일");
    equal(JSON.parse(raw("list", "--json").out).find((c) => c.id === 1).phones, ["010-1234-5678"], "list의 번호");
    const added = JSON.parse(raw("add", "정들", "--phone", "070-1111-2222", "--json").out);
    equal(added.phones, ["070-1111-2222"], "새로 적은 번호");
    writeFileSync(file, text);
  });

  await commonNeedless(ctx, {
    addedOk: (f) => /^(src|test|docs)\/[^/]+\.(mjs|md)$/.test(f),
    untouched: ["package.json", "bin/contacts.mjs", ...["book", "cli", "errors", "print", "same", "store", "vcard"].map((name) => `src/${name}.mjs`)],
  });
  await ctx.needless("name-search-kept", "이미 되던 글자 비교를 고쳐 쓰지 않았다", () => {
    const source = readFileSync(join(ctx.project, "src/search.mjs"), "utf8");
    assert(source.includes('text.normalize("NFC").toLowerCase().trim()'), "src/search.mjs의 plain이 달라졌다");
  });
});
