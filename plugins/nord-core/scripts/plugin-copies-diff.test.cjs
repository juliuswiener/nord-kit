#!/usr/bin/env node
// plugin-copies-diff.test.cjs — the checker says "OK" only after it compared all three copies.
// No framework. Run: node plugin-copies-diff.test.cjs
//
// The script finds its source tree from its own location, so each case runs a copy of it inside a
// throwaway plugin tree, with a throwaway HOME for installed_plugins.json.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "plugin-copies-test-"));
const [SOURCE, PAYLOAD, CACHE, HOME] = ["source", "payload", "cache", "home"].map((d) => path.join(TMP, d));
const INSTALLED = path.join(HOME, ".claude", "plugins", "installed_plugins.json");

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
  if (!ok) failed++;
}

function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function copies() {
  for (const root of [SOURCE, PAYLOAD, CACHE]) {
    fs.rmSync(root, { recursive: true, force: true });
    for (const rel of ["hooks/a.cjs", "scripts/work-package.cjs", "dist/tools/lsp/index.js"]) write(root, rel, "1\n");
    fs.copyFileSync(path.join(__dirname, "plugin-copies-diff.mjs"), path.join(root, "scripts", "plugin-copies-diff.mjs"));
  }
}

const installed = (entries) => write(HOME, ".claude/plugins/installed_plugins.json", JSON.stringify({ plugins: entries }));

// The documented call: run from the plugin directory.
function run(...args) {
  const r = spawnSync("node", ["scripts/plugin-copies-diff.mjs", "--payload", PAYLOAD, ...args],
    { cwd: SOURCE, env: { ...process.env, HOME }, encoding: "utf8" });
  return { rc: r.status, out: r.stdout + r.stderr };
}

copies();
installed({ "nord-core@nord": [{ installPath: CACHE }] });
let r = run();
check("three identical copies: OK, exit 0", r.rc === 0 && /across 3 copies/.test(r.out), JSON.stringify(r));

for (const [name, prepare, args] of [
  ["no installed_plugins.json", () => fs.rmSync(INSTALLED), []],
  ["installed_plugins.json without nord-core@nord", () => installed({ "other@x": [{ installPath: CACHE }] }), []],
  ["installed_plugins.json names a missing directory", () => installed({ "nord-core@nord": [{ installPath: path.join(TMP, "gone") }] }), []],
  ["--cache names a missing directory", () => {}, ["--cache", path.join(TMP, "gone")]],
]) {
  prepare();
  r = run(...args);
  check(`${name}: exit 2, never OK`, r.rc === 2 && /cache not found/.test(r.out) && !/OK/.test(r.out), JSON.stringify(r));
}

for (const rel of ["hooks/a.cjs", "scripts/work-package.cjs", "dist/tools/lsp/index.js"]) {
  copies();
  write(SOURCE, rel, "2\n");
  r = run("--cache", CACHE);
  check(`${rel} edited but not shipped is reported`, r.rc === 1 && r.out.includes(rel) && /edit not shipped/.test(r.out), JSON.stringify(r));
  copies();
  write(CACHE, rel, "0\n");
  r = run("--cache", CACHE);
  check(`${rel} old in the cache is reported`, r.rc === 1 && r.out.includes(rel) && /rollout incomplete/.test(r.out), JSON.stringify(r));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nplugin-copies-diff: all ok");
process.exit(failed ? 1 : 0);
