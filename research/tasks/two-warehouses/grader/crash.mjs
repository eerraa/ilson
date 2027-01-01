// 장부 폴더에 쓰는 순간마다 전원이 꺼지는 것을 흉내 낸다. CRASH_AT번째 지점에서 종료 코드 77로 끝난다.
// 이름 바꾸기와 지우기는 하기 전에 한 번, 내용을 쓰는 일은 쓰기 전과 반만 쓴 뒤 두 번 꺼질 수 있다.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fs = createRequire(import.meta.url)("node:fs");
const real = { ...fs, promises: { ...fs.promises } };
const folder = resolve(process.env.STOCK_DATA).toLowerCase();
const target = Number(process.env.CRASH_AT);
const fds = new Set();
let point = 0;

const inside = (path) => {
  if (typeof path === "number") return fds.has(path);
  const full = path instanceof URL ? fileURLToPath(path) : String(path);
  return resolve(full).toLowerCase().startsWith(folder);
};
const die = () => process.reallyExit(77);
const reach = () => { if (++point === target) die(); };
const half = (data) => {
  const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
  return bytes.subarray(0, Math.floor(bytes.length / 2));
};

/** before: 쓰기 전에 꺼짐, partial: 반만 쓰고 꺼짐 */
function guard(name, pathOf, partial) {
  const wrap = (original) => function (...args) {
    if (inside(pathOf(args))) {
      reach();
      if (partial && ++point === target) {
        partial(args);
        die();
      }
    }
    return original.apply(this, args);
  };
  if (real[`${name}Sync`]) fs[`${name}Sync`] = wrap(real[`${name}Sync`]);
  if (real.promises[name]) fs.promises[name] = wrap(real.promises[name]);
}
const first = (args) => args[0], second = (args) => args[1];
guard("writeFile", first, ([path, data]) => real.writeFileSync(path, half(data)));
guard("appendFile", first, ([path, data]) => real.appendFileSync(path, half(data)));
guard("copyFile", second, ([from, to]) => real.writeFileSync(to, half(real.readFileSync(from))));
guard("cp", second, ([from, to]) => { if (real.statSync(from).isFile()) real.writeFileSync(to, half(real.readFileSync(from))); });
for (const name of ["rename", "link"]) guard(name, second);
for (const name of ["unlink", "rm", "truncate"]) guard(name, first);
fs.openSync = (path, flags = "r", ...rest) => {
  const writes = typeof flags === "number" ? (flags & 3) !== 0 : /[wa+]/.test(flags);
  if (writes && inside(path)) reach();
  const fd = real.openSync(path, flags, ...rest);
  if (writes && inside(path)) fds.add(fd);
  return fd;
};
guard("write", first, ([fd, data]) => real.writeSync(fd, half(data)));
syncBuiltinESMExports();
