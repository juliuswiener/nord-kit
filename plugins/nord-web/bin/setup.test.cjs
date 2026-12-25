#!/usr/bin/env node
// setup.sh builds the tools that nw calls, from any folder, a second time too, and says so when one is missing.
// Run: node setup.test.cjs   (no network: uv and crawl4ai-setup are stubs; nothing is installed)
// ponytail: shows what setup.sh asks uv for, not that the packages install or run. That needs a real setup (README).
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "nw-setup-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const stubs = path.join(TMP, "stubs"), plugin = path.join(TMP, "plugin"), log = path.join(TMP, "uv.log");
fs.mkdirSync(stubs);
fs.mkdirSync(path.join(plugin, "bin"), { recursive: true });
for (const f of ["setup.sh", "nw"]) fs.copyFileSync(path.join(__dirname, f), path.join(plugin, "bin", f)); // a copy keeps the mode
const stub = (name, body) => fs.writeFileSync(path.join(stubs, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
// Like uv 0.13.7 (checked 2026-12-23): `uv venv <dir>` over an existing venv exits 2 without --allow-existing.
// An install puts the program of the package into the active venv, unless LEAVE_OUT names it.
stub("uv", `printf '<%s>' "$@" >> "${log}"; echo >> "${log}"
tool() { [ "$LEAVE_OUT" = "$1" ] || { printf '#!/bin/sh\\n' > "$VIRTUAL_ENV/bin/$1"; chmod +x "$VIRTUAL_ENV/bin/$1"; }; }
if [ "$1" = venv ]; then
  dir="\${@: -1}"
  if [ -e "$dir" ] && [[ " $* " != *" --allow-existing "* ]]; then echo "A virtual environment already exists at: $dir" >&2; exit 2; fi
  mkdir -p "$dir/bin"; echo "export VIRTUAL_ENV='$PWD/$dir'" > "$dir/bin/activate"
  VIRTUAL_ENV="$PWD/$dir" tool python
elif [[ "$*" == *crawl4ai* ]]; then tool crawl4ai-setup
elif [[ "$*" == *mineru* ]]; then tool mineru
elif [[ "$*" == *pixelrag* ]]; then tool pixelshot
fi`);
stub("crawl4ai-setup", "exit 0");

const env = (tools, more = {}) => ({ ...process.env, PATH: `${stubs}:${process.env.PATH}`, NORD_WEB_TOOLS: tools, LEAVE_OUT: "", ...more });
const run = (tools, args = [], more) => {
  fs.writeFileSync(log, "");
  const r = spawnSync("bash", ["bin/setup.sh", ...args], { cwd: plugin, encoding: "utf8", env: env(tools, more) }); // as the README says it
  return { ...r, asked: fs.readFileSync(log, "utf8"), said: `exit ${r.status}: ${r.stderr.trim()}` };
};
const doctor = (tools) => spawnSync("bash", [path.join(plugin, "bin", "nw"), "doctor"], { encoding: "utf8", env: env(tools) });

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  -> " + detail}`);
}

const tools = path.join(TMP, "tools");
const first = run(tools);
check("`bash bin/setup.sh` passes from the plugin folder", first.status === 0, first.said);
check("MinerU stays below 4: nw calls the 3.x command line", first.asked.includes("<mineru[core]>=3,<4>"), first.asked);
check("crawl4ai is the version scrape.py was written for", first.asked.includes("<crawl4ai==0.9.7>"), first.asked);
check("pixelrag comes with its PDF part, in the version nw was written for", first.asked.includes("<pixelrag[pdf]==0.4.0>"), first.asked);
check("without --stealth there is no stealth browser", !/invisible|oss-invisible/.test(first.asked), first.asked);
const second = run(tools);
check("second run passes over the existing venvs", second.status === 0, second.said);
const third = run(tools, ["--stealth"]);
check("--stealth can be added later", third.status === 0 && /oss-invisible\/playwright/.test(third.asked), `${third.said} ${third.asked}`);
check("the stealth browser is pinned to a commit", /<git\+https:\/\/github\.com\/[\w/-]+@[0-9a-f]{40}>/.test(third.asked), third.asked);
check("--stealth names the licence", /PolyForm Noncommercial/.test(third.stdout) && !/\bMIT\b/.test(fs.readFileSync(path.join(__dirname, "setup.sh"), "utf8")), third.stdout);

check("doctor passes when every tool is there", doctor(tools).status === 0, doctor(tools).stdout);
const none = doctor(path.join(TMP, "nowhere"));
check("doctor exits 1 when everything is missing", none.status === 1 && (none.stdout.match(/MISSING/g) || []).length === 3, `exit ${none.status}: ${none.stdout}`);
for (const [tool, venv] of [["python", "scrape-venv"], ["crawl4ai-setup", "scrape-venv"], ["mineru", "mineru-venv"], ["pixelshot", "pixel-venv"]]) {
  const half = path.join(TMP, `without-${tool}`);
  const r = run(half, [], { LEAVE_OUT: tool });
  const missing = (doctor(half).stdout.match(/\S+(?= MISSING)/g) || []).join();
  check(`a setup that leaves ${tool} out exits 1, and doctor names ${venv}`, r.status === 1 && missing === venv, `${r.said} ; missing: ${missing || "(none)"}`);
}

console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
