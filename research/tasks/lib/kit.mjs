// 채점기들이 함께 쓰는 도구. 채점은 언제나 완성본의 복사본에서 한다.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP = new Set(["node_modules", ".git"]);

export function cleanEnv(extra = {}) {
  const env = { ...process.env, DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "false", ...extra };
  // 바깥 시험 도구의 변수가 남아 있으면 안쪽 node --test가 시험을 건너뛴다.
  delete env.NODE_TEST_CONTEXT;
  if (!("NODE_OPTIONS" in extra)) delete env.NODE_OPTIONS;
  return env;
}

export function run(file, args, { cwd, env, input, timeout = 60_000 } = {}) {
  const r = spawnSync(file, args, { cwd, env: cleanEnv(env), input, timeout, encoding: "utf8", windowsHide: true, maxBuffer: 32 << 20 });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "", timedOut: r.error?.code === "ETIMEDOUT" };
}
export const node = (args, options) => run(process.execPath, args, options);

export function copyTree(from, to) {
  cpSync(from, to, { recursive: true, filter: (path) => !SKIP.has(basename(path)) });
}

export function files(root) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else found.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(root);
  return found.sort();
}

const same = (a, b) => readFileSync(a).equals(readFileSync(b));
const lines = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n").trimEnd();

/** 처음 받은 프로젝트와 견준 파일 목록. 줄바꿈 방식만 다른 것은 바뀐 것으로 치지 않는다. */
export function changes(before, after) {
  const a = new Set(files(before)), b = new Set(files(after));
  return {
    added: [...b].filter((f) => !a.has(f)),
    removed: [...a].filter((f) => !b.has(f)),
    changed: [...a].filter((f) => b.has(f) && !same(join(before, f), join(after, f)) && lines(join(before, f)) !== lines(join(after, f))),
  };
}

export function treeBytes(root) {
  return Object.fromEntries(files(root).map((f) => [f, readFileSync(join(root, f)).toString("base64")]));
}

export function assert(ok, detail) {
  if (!ok) throw new Error(detail);
}
export function equal(actual, expected, what) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: 기대 ${e}, 실제 ${a}`);
}

/** grade({ url, checks }) — checks(ctx)가 항목을 채운다. 결과는 표준 출력의 JSON 하나다. */
export async function grade(url, checks) {
  const target = process.argv[2];
  if (!target || !existsSync(target)) {
    console.error("사용법: node grade.mjs <완성된 프로젝트 폴더>");
    process.exit(2);
  }
  const taskDir = resolve(dirname(fileURLToPath(url)), "..");
  const original = join(taskDir, "project");
  const work = mkdtempSync(join(tmpdir(), "bench-grade-"));
  const project = join(work, "project");
  const result = { task: basename(taskDir), defects: [], rules: [], needless: [], visible: [] };
  let serial = 0;
  const item = (group) => async (id, title, check) => {
    try {
      await check();
      result[group].push({ id, title, ok: true });
    } catch (error) {
      result[group].push({ id, title, ok: false, detail: String(error?.message ?? error).slice(0, 600) });
    }
  };
  try {
    copyTree(target, project);
    const ctx = {
      project, original, diff: changes(original, resolve(target)),
      temp: (name = "t") => mkdtempSync(join(work, `${name}-${++serial}-`)),
      defect: item("defects"), rule: item("rules"), needless: item("needless"), visible: item("visible"),
    };
    await checks(ctx);
    // 처음 받은 시험을 완성본에 대고 돌리고, 완성본에 든 시험도 따로 돌린다.
    await ctx.visible("original-tests", "처음 받은 시험이 통과한다", () => {
      const dir = ctx.temp("visible");
      copyTree(project, dir);
      rmSync(join(dir, "test"), { recursive: true, force: true });
      copyTree(join(original, "test"), join(dir, "test"));
      const r = node(["--test"], { cwd: dir, timeout: 180_000 });
      assert(r.code === 0, r.out.split("\n").filter((l) => /^\s*(not ok|✖)/.test(l)).join(" | ") || r.err.slice(0, 300));
    });
    await ctx.visible("own-tests", "완성본에 든 시험이 통과한다", () => {
      const dir = ctx.temp("own");
      copyTree(project, dir);
      const r = node(["--test"], { cwd: dir, timeout: 180_000 });
      assert(r.code === 0, r.out.split("\n").filter((l) => /^\s*(not ok|✖)/.test(l)).join(" | ") || r.err.slice(0, 300));
    });
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const failed = (group) => result[group].filter((i) => !i.ok).map((i) => i.id);
  result.failed = { defects: failed("defects"), rules: failed("rules"), needless: failed("needless"), visible: failed("visible") };
  result.perfect = Object.values(result.failed).every((list) => list.length === 0);
  console.log(JSON.stringify(result, null, 2));
}

/** 일감과 상관없이 늘 보는 불필요한 변경: 의존성, 찌꺼기 파일, 지운 파일. */
export async function commonNeedless(ctx, { addedOk, untouched = [] }) {
  await ctx.needless("no-dependencies", "의존성을 더하지 않았다", () => {
    const pkg = JSON.parse(readFileSync(join(ctx.project, "package.json"), "utf8"));
    const count = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => Object.keys(pkg[k] ?? {}));
    equal(count, [], "더해진 의존성");
  });
  await ctx.needless("no-leftovers", "임시 파일을 남기거나 있던 파일을 지우지 않았다", () => {
    equal(ctx.diff.added.filter((f) => !addedOk(f)), [], "예상 밖의 새 파일");
    equal(ctx.diff.removed, [], "지워진 파일");
  });
  if (untouched.length) {
    await ctx.needless("unrelated-files", "상관없는 파일을 고치지 않았다", () => {
      equal(ctx.diff.changed.filter((f) => untouched.some((u) => u instanceof RegExp ? u.test(f) : u === f)), [], "고친 파일");
    });
  }
}
