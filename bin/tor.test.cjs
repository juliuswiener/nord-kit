#!/usr/bin/env node
// tor.cjs, the gate: every test file of the repo runs or stands in the list of exceptions with a reason; a red, a hanging
// and a skipped test show.   Run: node bin/tor.test.cjs
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "tor-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`);
}

// ---- this repo: the files are looked up here, not by tor.cjs ----
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", ".nord", "graphify-out"].includes(e.name)) continue;
    if (e.isDirectory()) walk(path.join(dir, e.name));
    else if (/\.test\.(cjs|mjs)$/.test(e.name)) files.push(path.relative(ROOT, path.join(dir, e.name)));
  }
})(ROOT);
const gate = JSON.parse(fs.readFileSync(path.join(ROOT, ".orch-gate.json"), "utf8")).argv.join(" ");
check(".orch-gate.json runs bin/tor.cjs", /\bnode bin\/tor\.cjs$/.test(gate), gate);
const listed = spawnSync(process.execPath, ["bin/tor.cjs", "--list"], { cwd: ROOT, encoding: "utf8" });
const lines = (listed.stdout || "").split("\n").filter(Boolean).map((l) => l.split("\t")); // laeuft|teil|aus <TAB> file <TAB> reason
check(`each of the ${files.length} test files is in the list of the gate, and none besides`, files.length > 40 && lines.map((l) => l[1]).sort().join() === files.sort().join(),
  { missing: files.filter((f) => !lines.some((l) => l[1] === f)), extra: lines.map((l) => l[1]).filter((f) => !files.includes(f)), err: listed.stderr });
check("a file that does not run, or runs in part, says why", lines.every(([how, , why]) => how === "laeuft" || (why || "").length > 20), lines.filter((l) => l[0] !== "laeuft"));

const wrong = spawnSync(process.execPath, ["plugins/nord-core/scripts/cochange.test.cjs", "gibtsnicht"], { cwd: ROOT, encoding: "utf8" });
check("cochange.test.cjs, which runs in parts: an unknown part is an error, not `all ok`", wrong.status === 1, wrong.stdout);

// ---- a repo of our own: what the gate says about its tests ----
const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true }); fs.writeFileSync(path.join(TMP, rel), text); };
const tor = (env = {}) => { const r = spawnSync(process.execPath, ["bin/tor.cjs"], { cwd: TMP, encoding: "utf8", env: { ...process.env, ...env } }); return { code: r.status, out: r.stdout + r.stderr }; };
put("bin/tor.cjs", fs.existsSync(path.join(__dirname, "tor.cjs")) ? fs.readFileSync(path.join(__dirname, "tor.cjs"), "utf8") : "");
put("a/one.test.cjs", 'console.log("ok   chatter"); console.log("skip X1 no yaml"); console.log("NICHT GEPRUEFT: rust: cargo fehlt");');
put("b/two.test.mjs", 'console.log("ok   FAIL and RED in the name of a green case")');
spawnSync("git", ["init", "-q", TMP]);
const green = tor();
check("green: exit 0, one line per test with its name and time, a file that is not in git yet runs too",
  green.code === 0 && /^ok +\d+\.\d s +a\/one\.test\.cjs$/m.test(green.out) && /^ok +\d+\.\d s +b\/two\.test\.mjs$/m.test(green.out), green);
check("what a test skipped is shown, its other lines are not", /skip X1 no yaml/.test(green.out) && /cargo fehlt/.test(green.out) && !/chatter/.test(green.out), green);
put("b/two.test.mjs", 'console.log("FAIL the reason"); process.exit(1)');
const red = tor();
check("red: exit 1, the test and its reason are named, the others ran", red.code === 1 && /^ROT .*b\/two\.test\.mjs/m.test(red.out) && /FAIL the reason/.test(red.out) && /one\.test\.cjs/.test(red.out), red);
put("b/two.test.mjs", 'import { spawn } from "node:child_process"; const c = spawn("sleep", ["60"], { stdio: "inherit" }); (await import("node:fs")).writeFileSync("pid", String(c.pid));');
const hang = tor({ TOR_GRENZE_S: "2" });
const pid = Number(fs.readFileSync(path.join(TMP, "pid"), "utf8"));
const alive = () => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
for (let i = 0; i < 20 && alive(); i++) spawnSync("sleep", ["0.1"]);
check("a test over the time limit is red, and its children are gone", hang.code === 1 && /^ROT .*two\.test\.mjs.*Zeitgrenze/m.test(hang.out) && !alive(), { ...hang, alive: alive() });
put("b/two.test.mjs", 'console.log("  FAIL x"); (async () => { await new Promise(() => {}); process.exit(1); })()');
const quiet = tor();
check("a red line is red, also when the test ends with exit 0", quiet.code === 1 && /^ROT .*two\.test\.mjs/m.test(quiet.out) && /FAIL x/.test(quiet.out), quiet);
put("b/two.test.mjs", 'console.log("RED y: z")');
check("so is the other word for it", tor().code === 1, tor());
put("b/two.test.mjs", "await new Promise(() => {});");
put("b/two.test.cjs", "(async () => { await new Promise(() => {}); console.log('ok'); })()");
const mute = tor();
check("a test that says nothing is red: it checked nothing", mute.code === 1 && /^ROT .*two\.test\.cjs.*keine Ausgabe/m.test(mute.out), mute);
fs.rmSync(path.join(TMP, "b/two.test.mjs"));
put("b/two.test.cjs", 'const c = require("child_process").spawn("sleep", ["25"], { detached: true, stdio: "inherit" }); c.unref(); require("fs").writeFileSync("pid2", String(c.pid)); console.log("ok   x"); process.exit(0)');
const t0 = Date.now(), away = tor();
check("a grandchild of its own group that keeps the output open does not hold the gate", away.code === 0 && Date.now() - t0 < 15000 && /^ok .*two\.test\.cjs/m.test(away.out), { ...away, ms: Date.now() - t0 });
try { process.kill(Number(fs.readFileSync(path.join(TMP, "pid2"), "utf8"))); } catch { /* gone */ }
fs.rmSync(path.join(TMP, "a"), { recursive: true }); fs.rmSync(path.join(TMP, "b"), { recursive: true });
check("no test at all is red, not green", tor().code === 1, tor());

console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
