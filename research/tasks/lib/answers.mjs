// 저장해 둔 답을 폴더로 펼친다. answer.json은 바탕(project 또는 reference) 위에 얹을 고침을 적는다.
//   restore: 정답에서 고친 파일을 처음 상태로 되돌림 · files/: 그대로 덮어쓸 파일 · edits: 한 곳씩 바꿀 글
//   remove: 지울 파일 · run: 마지막에 돌릴 node 명령 · expect: 떨어져야 하는 항목
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, copyTree } from "./kit.mjs";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

export function assemble(task, name, to) {
  if (name === "project") {
    copyTree(join(root, task, "project"), to);
    return {};
  }
  const dir = join(root, task, name);
  const answer = JSON.parse(read(join(dir, "answer.json")));
  assemble(task, name === "reference" ? "project" : answer.base, to);
  for (const file of answer.restore ?? []) writeFileSync(join(to, file), readFileSync(join(root, task, "project", file)));
  if (existsSync(join(dir, "files"))) copyTree(join(dir, "files"), to);
  for (const { file, find, replace } of answer.edits ?? []) {
    const text = read(join(to, file));
    if (text.split(find).length !== 2) throw new Error(`${task}/${name}: ${file}에서 고칠 곳을 하나로 찾지 못함: ${find.slice(0, 80)}`);
    writeFileSync(join(to, file), text.replace(find, () => replace));
  }
  for (const file of answer.remove ?? []) rmSync(join(to, file), { recursive: true });
  for (const args of answer.run ?? []) {
    const r = spawnSync(process.execPath, args, { cwd: to, env: cleanEnv(), encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`${task}/${name}: node ${args.join(" ")} 실패\n${r.stdout}${r.stderr}`);
  }
  return answer;
}
