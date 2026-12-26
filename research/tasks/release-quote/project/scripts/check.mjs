// 완성본이 manifest.json과 맞는지 본다.
import { hashes, manifestFile } from "./manifest.mjs";
import { readText, version } from "./paths.mjs";

const manifest = JSON.parse(readText(manifestFile));
const now = hashes();
const wrong = [...new Set([...Object.keys(manifest.files), ...Object.keys(now)])].filter((name) => manifest.files[name] !== now[name]);
if (manifest.version !== version()) wrong.push(`버전: 완성본 ${manifest.version}, package.json ${version()}`);
if (wrong.length) {
  console.error(`완성본이 맞지 않습니다.\n${wrong.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`release ${manifest.version} 이상 없음`);
}
