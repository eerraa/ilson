#!/usr/bin/env node
import { main } from "../src/cli.mjs";
import { RuleError } from "../src/errors.mjs";

try {
  process.stdout.write(main(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof RuleError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
