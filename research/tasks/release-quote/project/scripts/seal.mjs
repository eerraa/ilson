import { writeFileSync } from "node:fs";
import { hashes, manifestFile } from "./manifest.mjs";
import { version } from "./paths.mjs";

writeFileSync(manifestFile, `${JSON.stringify({ version: version(), files: hashes() }, null, 2)}\n`);
console.log("만듦    release/manifest.json");
