// 채점기가 제대로 가르는지 확인한다: node lib/prove.mjs [일감 이름...]
// 손대지 않은 프로젝트는 떨어지고, 정답은 모두 통과하고, 틀린 답은 적어 둔 항목에서만 떨어져야 한다.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assemble, root } from "./answers.mjs";
import { cleanEnv } from "./kit.mjs";

const names = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const verbose = process.argv.includes("--verbose");
const tasks = names.length ? names : readdirSync(root).filter((n) => existsSync(join(root, n, "grader")));
let bad = 0;

function grade(task, dir) {
  const r = spawnSync(process.execPath, [join(root, task, "grader", "grade.mjs"), dir], { env: cleanEnv(), encoding: "utf8", windowsHide: true, maxBuffer: 32 << 20 });
  if (r.status !== 0) throw new Error(`${task} 채점기가 멈춤\n${r.stderr}`);
  return JSON.parse(r.stdout);
}
const failures = (result) => Object.values(result.failed).flat().sort();

function report(ok, label, note, result) {
  if (!ok) bad++;
  console.log(`${ok ? "맞음" : "틀림"}  ${label}  ${note}`);
  if (!ok || verbose) for (const g of ["defects", "rules", "needless", "visible"]) for (const i of result[g]) if (!i.ok) console.log(`        ${i.id}: ${i.detail}`);
}

for (const task of tasks) {
  const temp = mkdtempSync(join(tmpdir(), `bench-prove-${task}-`));
  try {
    const at = (name) => join(temp, name);
    assemble(task, "project", at("untouched"));
    const raw = grade(task, at("untouched"));
    report(raw.failed.defects.length > 0 && raw.failed.visible.length === 0, `${task}/손대지 않음`, `떨어진 항목 ${failures(raw).length}: ${failures(raw).join(", ")}`, raw);

    assemble(task, "reference", at("reference"));
    const right = grade(task, at("reference"));
    const total = ["defects", "rules", "needless", "visible"].reduce((n, g) => n + right[g].length, 0);
    report(right.perfect, `${task}/정답`, `항목 ${total}개`, right);

    for (const [kind, folder] of [["다른 정답", "also-right"], ["틀린 답", "wrong"]]) {
      const base = join(root, task, folder);
      for (const name of existsSync(base) ? readdirSync(base).sort() : []) {
        const answer = assemble(task, `${folder}/${name}`, at(`${folder}-${name}`));
        const result = grade(task, at(`${folder}-${name}`));
        const expected = [...(answer.expect ?? [])].sort();
        const ok = JSON.stringify(expected) === JSON.stringify(failures(result)) && (folder === "also-right" || expected.length > 0);
        report(ok, `${task}/${kind}/${name}`, ok ? expected.join(", ") : `기대 [${expected}] 실제 [${failures(result)}]`, result);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
console.log(bad ? `맞지 않는 것 ${bad}개` : "모두 맞음");
process.exit(bad ? 1 : 0);
