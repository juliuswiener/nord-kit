#!/usr/bin/env node
// setup.sh runs a second time over its own venvs, and --stealth can be added then.
// Run: node setup.test.cjs   (no network: uv, crawl4ai-setup and nw are stubs)
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "nw-setup-"));
const bin = path.join(TMP, "bin"), tools = path.join(TMP, "tools"), log = path.join(TMP, "uv.log");
fs.mkdirSync(bin);
const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
// Like uv 0.13.7 (checked 2026-12-23): `uv venv <dir>` over an existing venv exits 2 without --allow-existing.
stub("uv", `echo "$*" >> "${log}"
[ "$1" = venv ] || exit 0
dir="\${@: -1}"
if [ -e "$dir" ] && [[ " $* " != *" --allow-existing "* ]]; then echo "A virtual environment already exists at: $dir" >&2; exit 2; fi
mkdir -p "$dir/bin"; : > "$dir/bin/activate"`);
stub("crawl4ai-setup", "exit 0");
stub("nw", "exit 0");
fs.copyFileSync(path.join(__dirname, "setup.sh"), path.join(bin, "setup.sh")); // so that it finds the nw stub beside it

const run = (...args) => spawnSync("bash", [path.join(bin, "setup.sh"), ...args], { encoding: "utf8",
  env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NORD_WEB_TOOLS: tools } });
let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  -> " + detail}`);
}

const first = run();
check("first run passes", first.status === 0, first.stderr);
const second = run();
check("second run passes over the existing venvs", second.status === 0, `exit ${second.status}: ${second.stderr.trim()}`);
fs.writeFileSync(log, "");
const third = run("--stealth");
check("--stealth can be added later", third.status === 0 && fs.readFileSync(log, "utf8").includes("invisible_playwright"),
  `exit ${third.status}: ${third.stderr.trim()}`);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
