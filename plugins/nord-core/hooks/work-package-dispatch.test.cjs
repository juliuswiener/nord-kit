#!/usr/bin/env node
// work-package-dispatch.test.cjs — payload checks for the implementer-start hook.
// Run: node work-package-dispatch.test.cjs [path-to-hook.cjs]
// Real-shape PreToolUse(Agent) payloads against a throwaway Go repo with a graph of two
// nodes: this gate must not depend on another project's checkout or its ignored graph
// (scripts/work-package.test.cjs covers a real graph). The decomposition is pinned through
// WORK_PACKAGE_QUESTIONS so no model is called. Needs ast-grep on PATH. Vault: backlog/nord/implementierer-paket-aus-dem-graphen.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const HOOK = path.resolve(process.argv[2] || path.join(__dirname, "work-package-dispatch.cjs"));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wp-dispatch-"));
const repo = path.join(tmp, "repo");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
fs.mkdirSync(path.join(repo, "internal", "agent"), { recursive: true });
fs.writeFileSync(path.join(repo, "internal", "agent", "agent.go"),
  "package agent\n\ntype Agent struct{ inbox []string }\n\nfunc (a *Agent) Deliver(msg string) error {\n\ta.inbox = append(a.inbox, msg)\n\treturn nil\n}\n");
git("init", "-q");
git("add", "internal/agent/agent.go");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "agent");
const node = (id, label, line) => ({ id, label, file_type: "code", source_file: "internal/agent/agent.go", source_location: `L${line}` });
fs.mkdirSync(path.join(repo, "graphify-out"));
fs.writeFileSync(path.join(repo, "graphify-out", "graph.json"), JSON.stringify({
  built_at_commit: git("rev-parse", "HEAD").trim(),
  nodes: [node("agent", "Agent", 3), node("deliver", ".Deliver()", 5)],
  links: [{ source: "agent", target: "deliver", relation: "method", confidence: "EXTRACTED", source_location: "L5" }],
}));
const bare = path.join(tmp, "nograph");
execFileSync("git", ["init", "-q", bare]);
const qFile = path.join(tmp, "q.json");
fs.writeFileSync(qFile, JSON.stringify({ symbols: ["Deliver"], affected: [], terms: [], subsystems: ["agent"] }));

function run(toolInput, { cwd = repo, tool = "Agent", env = {} } = {}) {
  const payload = { session_id: "s", transcript_path: "/tmp/t.jsonl", cwd, permission_mode: "default",
    hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput };
  const r = spawnSync("node", [HOOK], { input: JSON.stringify(payload), encoding: "utf8",
    env: { ...process.env, WORK_PACKAGE_QUESTIONS: qFile, ...env } });
  let out = null;
  try { out = JSON.parse(r.stdout).hookSpecificOutput; } catch { /* no output = pass-through */ }
  return { status: r.status, out, stderr: r.stderr };
}

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  -> " + detail}`);
}

const PROMPT = "Deliver blockiert unter a.mu, wenn stdin voll ist. Erwartete Subsysteme: agent.";
const impl = { subagent_type: "nord-core:implementer", description: "fix", prompt: PROMPT };

let r = run(impl);
const p = r.out && r.out.updatedInput && r.out.updatedInput.prompt;
check("implementer spawn gets the package appended", Boolean(p && p.startsWith(PROMPT) && /Arbeitspaket/.test(p)), r.stderr.slice(0, 300));
check("the package names its commit", Boolean(p && /Stand: [0-9a-f]{40}/.test(p)));
check("the package carries the change target's code", Boolean(p && p.includes("func (a *Agent) Deliver(")));
check("the other tool_input fields survive", r.out && r.out.updatedInput.subagent_type === "nord-core:implementer"
  && r.out.updatedInput.description === "fix");
check("decision is allow, with a reason naming the run", r.out && r.out.permissionDecision === "allow"
  && /run-\d+/.test(r.out.permissionDecisionReason || ""), JSON.stringify(r.out && r.out.permissionDecisionReason));
check("the run is written but not activated (the guard would hit the instructor too)",
  (fs.existsSync(path.join(repo, ".nord", "work-package"))
    && fs.readdirSync(path.join(repo, ".nord", "work-package")).some((d) => d.startsWith("run-")))
  && !fs.existsSync(path.join(repo, ".nord", "work-package", "active")));

check("Task (older name) is handled like Agent", Boolean(run(impl, { tool: "Task" }).out));
check("another role passes untouched", run({ ...impl, subagent_type: "nord-core:reviewer" }).out === null);
check("no subagent_type passes untouched", run({ prompt: PROMPT }).out === null);
check("a repo without graph passes untouched", run(impl, { cwd: bare }).out === null);
check("the opt-out marker passes untouched", run({ ...impl, prompt: PROMPT + "\n[kein-arbeitspaket]" }).out === null);
check("a prompt that already carries a package is not packed twice",
  run({ ...impl, prompt: p || "x" }).out === null);
const broken = run(impl, { env: { WORK_PACKAGE_QUESTIONS: path.join(tmp, "missing.json") } });
check("a failing dispatch fails open: exit 0, no output", broken.status === 0 && broken.out === null, broken.stderr.slice(0, 200));

// Review r-kit-hooks Nr. 7: the hook's timeout ends only the node child, so the model call has to end first by
// itself. A preload records both timeouts and shortens the model call's to 1 s; the stub hangs and ignores TERM.
const stubs = path.join(tmp, "stubs"), spawns = path.join(tmp, "spawns.log"), pidFile = path.join(tmp, "claude.pid");
fs.mkdirSync(stubs);
fs.writeFileSync(path.join(stubs, "claude"), `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nexec sleep 30\n`, { mode: 0o755 });
fs.writeFileSync(path.join(stubs, "preload.cjs"), `const cp = require("child_process"), fs = require("fs"), real = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (cmd === "claude" || cmd === "node") fs.appendFileSync(${JSON.stringify(spawns)}, JSON.stringify([cmd, opts.timeout || 0]) + "\\n");
  return real(cmd, args, cmd === "claude" && opts.timeout ? { ...opts, timeout: 1000 } : opts);
};\n`);
const t0 = Date.now();
const hung = run(impl, { env: { WORK_PACKAGE_QUESTIONS: "", PATH: `${stubs}:${process.env.PATH}`,
  NODE_OPTIONS: `--require ${path.join(stubs, "preload.cjs")}` } });
const took = Date.now() - t0;
const limit = Object.fromEntries(fs.readFileSync(spawns, "utf8").trim().split("\n").map((l) => JSON.parse(l)));
check("the model call has a limit below the hook's own limit for the dispatch",
  limit.claude > 0 && limit.claude < limit.node, JSON.stringify(limit));
let alive = true;
try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0); } catch { alive = false; }
check("a hanging model call is killed, no claude process stays behind", !alive && took < 20000, `alive ${alive}, ${took} ms`);
check("...and the spawn passes untouched", hung.status === 0 && hung.out === null, hung.stderr.slice(0, 200));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
