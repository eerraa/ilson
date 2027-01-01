// 답 하나를 폴더로 만든다: node lib/assemble.mjs <일감> <project|reference|wrong/이름|also-right/이름> <새 폴더>
import { existsSync } from "node:fs";
import { assemble } from "./answers.mjs";

const [task, answer, to] = process.argv.slice(2);
if (!task || !answer || !to || existsSync(to)) {
  console.error("사용법: node lib/assemble.mjs <일감> <project|reference|wrong/이름> <아직 없는 폴더>");
  process.exit(2);
}
assemble(task, answer, to);
