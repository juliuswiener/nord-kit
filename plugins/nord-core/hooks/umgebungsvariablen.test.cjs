#!/usr/bin/env node
// umgebungsvariablen.test.cjs — every NORD_*, ORCH_* and WORK_* variable the plugins read stands in the table of
// TOOLING.md, and the table names none that no code reads.
// Run: node umgebungsvariablen.test.cjs
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const PLUGINS = path.resolve(__dirname, "../..");
const TOOLING = path.join(PLUGINS, "nord-core/TOOLING.md");
const SKIP = new Set(["node_modules", "bridge", "dist", "skills", "agents", "commands"]);
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  SKIP.has(e.name) || e.isSymbolicLink() ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

const inCode = new Map();
for (const f of walk(PLUGINS)) {
  if (!/(\.(cjs|mjs|js|ts|sh|json|py)|\/bin\/[\w-]+)$/.test(f) || /\.(test|bench|fixture)\./.test(f)) continue;
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (/^\s*(\/\/|\*|\/\*|#)/.test(line)) continue; // a comment reads no variable
    for (const [name] of line.matchAll(/\b(?:NORD|ORCH|WORK)_[A-Z0-9_]*[A-Z0-9]\b/g)) if (!inCode.has(name)) inCode.set(name, path.relative(PLUGINS, f));
  }
}
const inTable = new Set([...fs.readFileSync(TOOLING, "utf8").matchAll(/^\| `([A-Z0-9_]+)` \|/gm)].map((m) => m[1]));

const undocumented = [...inCode].filter(([n]) => !inTable.has(n));
const unread = [...inTable].filter((n) => !inCode.has(n));
for (const [n, f] of undocumented) console.log(`FAIL ${n} (${f}) is missing in the table of TOOLING.md`);
for (const n of unread) console.log(`FAIL ${n} stands in the table of TOOLING.md, and no code reads it`);
if (inCode.size < 20) console.log(`FAIL only ${inCode.size} variables found in the code: the search itself is broken`);
console.log(`${inCode.size} variables in the code, ${inTable.size} in the table`);
process.exit(undocumented.length || unread.length || inCode.size < 20 ? 1 : 0);
