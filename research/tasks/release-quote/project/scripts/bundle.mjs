// src/main.mjs에서 시작해 불러 쓰는 소스를 모두 한 파일로 묶는다.
import { basename, dirname, join, resolve } from "node:path";
import { readText } from "./paths.mjs";

const IMPORT = /^import\s+(?:(\w+)|\{([^}]*)\}|\*\s+as\s+(\w+))\s+from\s+"([^"]+)";[ \t]*$/gm;
const names = (text) => text.split(",").map((part) => part.trim()).filter(Boolean).map((part) => part.split(/\s+as\s+/));

export function bundle(entry) {
  const done = new Map();
  const chunks = [];

  function add(path, from = []) {
    if (from.includes(path)) throw new Error(`서로 불러 쓰는 소스가 있습니다: ${[...from, path].map((p) => basename(p)).join(" → ")}`);
    if (done.has(path)) return done.get(path);
    const id = `$${done.size}_${basename(path, ".mjs").replace(/\W/g, "_")}`;
    const exported = [];
    let source = readText(path).replace(IMPORT, (_, one, some, all, target) => {
      const module = target.startsWith("node:")
        ? `process.getBuiltinModule("${target}")`
        : add(resolve(dirname(path), target), [...from, path]);
      if (one) return `const ${one} = ${target.startsWith("node:") ? module : `${module}.default`};`;
      if (all) return `const ${all} = ${module};`;
      return `const { ${names(some).map(([name, local]) => (local ? `${name}: ${local}` : name)).join(", ")} } = ${module};`;
    });
    source = source
      .replace(/^export\s+((?:async\s+)?function\*?|class|const|let)\s+(\w+)/gm, (_, kind, name) => {
        exported.push(name);
        return `${kind} ${name}`;
      })
      .replace(/^export\s+\{([^}]*)\};[ \t]*$/gm, (_, some) => {
        for (const [local, name] of names(some)) exported.push(name ? `${name}: ${local}` : local);
        return "";
      });
    const left = /^(?:import|export)\b.*$/m.exec(source);
    if (left) throw new Error(`${basename(path)}: 묶을 수 없는 문장입니다. ${left[0]}`);
    done.set(path, id);
    chunks.push(`// ${basename(path)}\nconst ${id} = (() => {\n${source.trim()}\nreturn { ${exported.join(", ")} };\n})();\n`);
    return id;
  }

  add(join(entry));
  return `#!/usr/bin/env node\n// 빌드가 만든 파일입니다. src를 고치고 다시 빌드하세요.\n${chunks.join("\n")}`;
}
