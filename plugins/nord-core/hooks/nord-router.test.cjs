#!/usr/bin/env node
// nord-router.test.cjs — what each role reads from the NORD ROUTER hook.
// Run: node nord-router.test.cjs [path-to-hook.js]
// Runs the real hook twice: without ORCH_CAN_SPAWN (a worker) and with it (the instructor).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HOOK = path.resolve(process.argv[2] || path.join(__dirname, "nord-router.js"));

// The hook copies the statusline of THIS tree into the config directory: never into the live one.
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nord-router-cfg-"));
process.on("exit", () => fs.rmSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true, force: true }));

function render(env, payload = {}, hook = HOOK) {
  const base = { ...process.env };
  delete base.ORCH_CAN_SPAWN;
  delete base.ORCH_ADVICE;
  const r = spawnSync("node", [hook], { env: { ...base, ...env }, encoding: "utf8", input: JSON.stringify(payload) });
  if (r.status !== 0) throw new Error(`hook exit ${r.status}: ${r.stderr}`);
  return r.stdout;
}

let failed = 0;
function check(name, ok) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
}

const worker = render({});
const instructor = render({ ORCH_CAN_SPAWN: "1" });

// The worker reads no rule or catalogue it cannot act on...
check("worker: no 'Not loaded' section", !worker.includes("Not loaded"));
check("worker: no 'unless its preset is `qualifier`' (Workflow/Task denial)", !worker.includes("unless its preset is `qualifier`"));
check("worker: no 'Run it yourself' memory rule", !worker.includes("Run it yourself before you hand work over"));
// ...but still learns what the dagger in its table means.
check("worker: dagger is still explained", worker.includes("`†` runs in the main session only"));
check("worker: table is still there", worker.includes("| **Implement**"));

check("instructor: 'Not loaded' kept", instructor.includes("Not loaded"));
check("instructor: names the off plugins, not their tools", instructor.includes("`nord-ee`") && !instructor.includes("ee-reference"));
check("instructor: 'unless its preset is `qualifier`' kept", instructor.includes("unless its preset is `qualifier`"));
check("instructor: 'Run it yourself' kept", instructor.includes("Run it yourself before you hand work over"));
check("instructor: vault first, the memory search only when the vault is silent", /vault[^\n]*\n?[^\n]*`mcp__plugin_nord-mem_mcp-search__search`[^\n]*only when the vault/i.test(instructor));
// The skill mem-search left the nord-mem fork on 2026-09-06 (skill-deny.cjs): no routed text may ask for it.
const COMPACT = fs.readFileSync(path.join(__dirname, "nord-router.js"), "utf8");
const RESEARCHER = fs.readFileSync(path.join(__dirname, "..", "agents", "researcher.md"), "utf8");
for (const [name, text] of [["ROUTING.md", instructor], ["nord-router.js", COMPACT], ["researcher.md", RESEARCHER]])
  check(`${name}: does not name the removed skill mem-search`, !/(?<![\w-])mem-search(?![\w-])/.test(text));
check("instructor: dagger explained", instructor.includes("`†` runs in the main session only"));

check("no marker text reaches either role", !worker.includes("instructor-only") && !instructor.includes("instructor-only"));

// Skills are called by their full name: the short `plan` hits the built-in command /plan ("plan is a
// UI command, not a skill") and costs a turn. The table and the inline fallback must say the same names.
const SKILLS = ["plan", "implement", "review", "cleanup", "diagnose", "research", "orient", "verify", "commit-message", "interactive", "abort"];
const defaultCells = (text) => text.split("\n").filter((l) => l.startsWith("| **")).map((l) => l.split(/(?<!\\)\|/)[2].trim());
for (const [role, text] of [["worker", worker], ["instructor", instructor]]) {
  const cells = defaultCells(text);
  const short = SKILLS.filter((s) => !cells.some((c) => c.startsWith("`nord-core:" + s + "`")));
  check(`${role}: the Default column names all ${SKILLS.length} skills nord-core:<name>${short.length ? ` (missing: ${short.join(", ")})` : ""}`, short.length === 0);
}
// The fallback is what the hook says when ROUTING.md is missing: run a copy of it with none beside it.
const lone = fs.mkdtempSync(path.join(os.tmpdir(), "nord-router-"));
fs.mkdirSync(path.join(lone, "hooks"));
fs.copyFileSync(HOOK, path.join(lone, "hooks", "nord-router.js"));
const fallback = render({}, {}, path.join(lone, "hooks", "nord-router.js"));
fs.rmSync(lone, { recursive: true, force: true });
check("fallback (no ROUTING.md): the hook emits its inline routing", fallback.includes("canonical task routing"));
const fallbackShort = SKILLS.filter((s) => !new RegExp(`nord-core:${s}(?![\\w-])`).test(fallback));
check(`fallback: names all ${SKILLS.length} skills nord-core:<name>${fallbackShort.length ? ` (missing: ${fallbackShort.join(", ")})` : ""}`, fallbackShort.length === 0);

// The statusline: a session of an older plugin version must not put its copy over a newer one.
{
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "nord-router-hud-"));
  const hud = path.join(cfg, "hud", "nord-hud.mjs");
  const session = (version) => { // a copy of the plugin whose hud names its version
    const root = path.join(cfg, `plugin-${version}`);
    for (const d of ["hooks", "hud", ".claude-plugin"]) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.copyFileSync(HOOK, path.join(root, "hooks", "nord-router.js"));
    fs.writeFileSync(path.join(root, "hud", "nord-hud.mjs"), `// ${version}`);
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ version }));
    render({ CLAUDE_CONFIG_DIR: cfg }, {}, path.join(root, "hooks", "nord-router.js"));
    return fs.readFileSync(hud, "utf8");
  };
  check("hud: a first session installs its copy", session("1.73.13") === "// 1.73.13");
  check("hud: a newer version replaces it", session("1.74.9") === "// 1.74.9");
  check("hud: 1.74.10 is newer than 1.74.9", session("1.74.10") === "// 1.74.10");
  check("hud: an older session leaves the newer copy", session("1.73.13") === "// 1.74.10");
  fs.writeFileSync(hud, "// damaged");
  check("hud: the same version repairs its copy", session("1.74.10") === "// 1.74.10");
  check("hud: no temporary file is left", fs.readdirSync(path.dirname(hud)).every((f) => !f.includes(".tmp")));
  fs.rmSync(cfg, { recursive: true, force: true });
}

// Plan and Research fan out into many agents: both sources of the router text name the token cost.
const COST = /15-fach|15×|15x|15 times/;
for (const [role, text] of [["worker", worker], ["instructor", instructor]]) {
  const rows = text.split("\n");
  const free = ["Plan", "Research"].filter((t) => !rows.some((l) => l.startsWith(`| **${t}**`) && COST.test(l)));
  check(`${role}: the Plan and Research rows name the token cost${free.length ? ` (missing: ${free.join(", ")})` : ""}`, free.length === 0);
}
for (const tag of ["PLAN", "RESEARCH"]) {
  check(`fallback: the ${tag} line names the token cost`, fallback.split("\n").some((l) => l.startsWith(`${tag}:`) && COST.test(l)));
}

// review --deep: a verifier sees every finding of a diff, but only the high and critical ones of a repo (review/SKILL.md).
for (const [role, text] of [["worker", worker], ["instructor", instructor], ["fallback", fallback]]) {
  const line = text.split("\n").find((l) => l.startsWith("| **Review**") || l.startsWith("REVIEW:")) || "";
  const deep = line.slice(line.indexOf("--deep"));
  check(`${role}: --deep does not promise a verifier for every finding of a repo`, line !== "" && /every finding for `?diff/.test(deep) && /high and critical[^)]*`?repo/.test(deep));
}

// A fork replays its parent's transcript, which already holds the router: say nothing twice.
check("fork start: no output", render({}, { source: "fork" }) === "");
for (const source of ["startup", "resume", "clear", "compact"]) {
  check(`${source} start: router emitted`, render({}, { source }).includes("NORD ROUTER ACTIVE"));
}

// ORCH_ADVICE=off: the router table is advice, not a guard. The hook says nothing and exits 0
// (an A/B arm without advice). Only the value "off" counts; any other value is today's output.
const offRun = spawnSync("node", [HOOK], { env: { ...process.env, ORCH_ADVICE: "off" }, encoding: "utf8", input: JSON.stringify({ source: "startup" }) });
check("ORCH_ADVICE=off: no output, exit 0", offRun.status === 0 && offRun.stdout === "");
const plain = render({}, { source: "startup" });
for (const v of ["on", "1", "OFF", ""]) {
  check(`ORCH_ADVICE=${JSON.stringify(v)}: router emitted exactly as without the variable`, render({ ORCH_ADVICE: v }, { source: "startup" }) === plain && plain.includes("NORD ROUTER ACTIVE"));
}

process.exit(failed ? 1 : 0);
