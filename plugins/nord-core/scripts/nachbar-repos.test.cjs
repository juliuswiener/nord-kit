#!/usr/bin/env node
// nachbar-repos.test.cjs — the tests that read the private repositories orch_tui and vault, on a machine
// without them: they say NICHT GEPRUEFT and end green, and what needs neither still runs.
// Run: node nachbar-repos.test.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "nachbar-repos-"));
const env = { ...process.env, HOME: home };
delete env.WP_TEST_REPO;
let failed = 0;
for (const [file, still] of [
  ["vault-context.test.cjs", "glob"],
  ["work-package.recall.test.cjs", null],
  ["work-package.test.cjs", "typordner"],
]) {
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { env, encoding: "utf8" });
  const open = (r.stdout.match(/^NICHT GEPRUEFT: .* not found at /gm) || []).length;
  const ok = r.status === 0 && open > 0 && !/^FAIL/m.test(r.stdout) && (!still || r.stdout.includes(`ok   ${still}: `));
  if (!ok) failed++;
  // The lines of the child stay out of the output: the gate would show them as its own.
  console.log(`${ok ? "ok  " : "FAIL"} ${file}: ${open} parts left out${ok ? "" : `  -> exit ${r.status} ${(r.stdout + r.stderr).slice(0, 300)}`}`);
}
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
