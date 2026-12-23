// Run every test-*.mjs file in this directory in order. Exits non-zero if any fail.
// test-unit.mjs needs no fonts; test-fonts.mjs auto-discovers whatever is in fonts/ (or $FONTS_DIR).
import { execSync } from "node:child_process";
import { readdirSync } from "node:fs";

const tests = readdirSync(new URL(".", import.meta.url))
  .filter(f => f.startsWith("test-") && f.endsWith(".mjs"))
  .sort();

let anyFailed = false;
for (const t of tests) {
  console.log(`\n━━━ ${t} ━━━`);
  try {
    execSync(`node test/${t}`, { stdio: "inherit", cwd: process.cwd() });
  } catch {
    anyFailed = true;
  }
}

console.log(anyFailed ? "\n❌ some tests failed" : "\n✅ all tests passed");
process.exit(anyFailed ? 1 : 0);
