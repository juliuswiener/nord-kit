#!/usr/bin/env node
// skill-anleitungen.test.cjs — do the commands and scripts in the skill texts do what the text around them says?
// Run: node skill-anleitungen.test.cjs   (from plugins/nord-core/hooks, or by path)
//
// Review r-skills-rest (2026-12-24). An agent follows a skill to the letter, so the cases take the command or the
// script block OUT of the text and run it: git blocks in a probe repo, tmux commands against a server of our own,
// Workflow scripts under workflow-harness.cjs with a stub agent(). V1 and V3 read phrases; that is all a table allows.
//
// ponytail: a case shows that the command is right, not that an agent runs it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { runScript } = require("./workflow-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, "skills", rel), "utf8");
const flat = (s) => s.replace(/\s+/g, " ").trim();
const section = (text, from, to) => {
  const a = text.indexOf(from);
  const b = a < 0 ? -1 : text.indexOf(to, a + from.length);
  return a < 0 ? "" : text.slice(a, b < 0 ? undefined : b);
};
const block = (text, lang) => (new RegExp("```" + lang + "\\n([\\s\\S]*?)\\n```").exec(text) || [, ""])[1];

let red = 0;
let total = 0;
let skipped = 0;
function kase(id, name, ok, detail = []) {
  total++;
  console.log(`${ok ? "ok  " : "FAIL"} ${id} ${name}`);
  if (!ok) { red++; for (const d of detail) console.log(`       ${d}`); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "skill-anl-"));
const put = (file, text = "") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sh = (cmd, cwd, env = {}) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", timeout: 20000, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } });
  return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
};
const lines = (s) => s.split("\n").filter((l) => l.trim() !== "");

const DIFF = read("review/references/diff.md");
const DEEP = read("review/references/diff-deep.md");
const DEEP_SRC = block(DEEP, "javascript");
const A11Y = read("review/references/lens-a11y.md");
const A11Y_SRC = block(A11Y, "javascript");

(async () => {
  // ---- V1..V3: the verdict. A CRITICAL a verifier upheld without a repro is `medium`: it must block. ----
  const row = (name) => flat(DIFF.split("\n").find((l) => l.startsWith(`| **${name}**`)) || "");
  const rule2 = flat(section(read("review/SKILL.md"), "2. **One severity vocabulary.**", "3. **Read-only"));
  const both = /high or medium confidence/i;
  kase("V1", "diff.md and review/SKILL.md: CRITICAL/HIGH at high or medium confidence is REQUEST CHANGES and rules out APPROVE",
    both.test(row("REQUEST CHANGES")) && both.test(row("APPROVE")) && (rule2.match(new RegExp(both.source, "gi")) || []).length === 2,
    [row("APPROVE"), row("REQUEST CHANGES"), rule2]);

  // One finding; the reviewer rates it `own`, the verifier answers `verdict`. What confidence leaves the script?
  const deep = async (own, verdict) => {
    const agent = async (prompt, opts) => opts.label === "review:correctness"
      ? { findings: [{ file: "a.js", line: 1, severity: "critical", confidence: own, title: "t", detail: "d" }] }
      : opts.label.startsWith("review:") ? { findings: [] } : verdict;
    try { return ((await runScript(DEEP_SRC, { target: "x" }, agent)).out.findings[0] || {}).confidence; } catch (e) { return `threw ${e.message}`; }
  };
  const held = { isReal: true, reason: "r", reproduced: "na" };
  const v2 = {
    "own low, upheld": await deep("low", held), "own high, upheld": await deep("high", held),
    "own low, repro with command": await deep("low", { ...held, reproduced: "confirmed", reproCmd: "node t.js" }),
    "own high, repro without command": await deep("high", { ...held, reproduced: "confirmed" }),
    "own high, no verdict": await deep("high", null),
  };
  kase("V2", "diff-deep.md: the confidence of a returned finding is the tier of its verdict (upheld = medium, repro with command = high, no verdict = unverified), not the reviewer's own",
    Object.values(v2).join() === "medium,medium,high,medium,unverified", [JSON.stringify(v2)]);
  const phaseA = flat(section(DEEP, "### Phase A", "### Phase B"));
  kase("V3", "diff-deep.md Phase A does not send the agent back to the reviewer's own confidence (FINDINGS_SCHEMA), and says what an unverified CRITICAL/HIGH does to the verdict",
    phaseA !== "" && !/FINDINGS_SCHEMA|matches the schema field/.test(phaseA) && /unverified/.test(phaseA), [phaseA.slice(0, 500)]);

  // ---- T1..T3: the target. A new file is in no diff, a committed branch is in no `git diff HEAD`. ----
  const target = block(section(DIFF, "## Target", "\n## General pass"), "bash");
  const repo = (name, steps) => {
    const d = path.join(TMP, name); fs.mkdirSync(d);
    put(path.join(d, "old.txt"), "1\n");
    const init = sh("git init -q -b main && git config user.name t && git config user.email t@example.org && git add old.txt && git commit -qm one", d);
    if (init.code !== 0) throw new Error(`probe repo: ${init.err}`);
    if (steps) { const r = sh(steps, d); if (r.code !== 0) throw new Error(`probe repo ${name}: ${r.err}`); }
    return target === "" ? { code: null, out: "", err: "no ```bash block under '## Target' in diff.md" } : sh(target, d);
  };
  const dirty = repo("dirty", "echo 2 >> old.txt; mkdir new; echo x > new/fresh.js; echo n > .gitignore; echo ignored.log >> .gitignore; echo l > ignored.log");
  kase("T1", "diff.md Target: a changed file and a new, unversioned file in a new folder are both listed; an ignored one is not",
    dirty.code === 0 && dirty.out.includes("old.txt") && dirty.out.includes("new/fresh.js") && !dirty.out.includes("ignored.log"), [JSON.stringify(dirty)]);
  const commit = "git checkout -qb feat && echo x > feat.js && git add feat.js && git commit -qm two";
  const branch = repo("branch", commit);
  // the remote's main branch is `trunk`, and it has moved on: `theirs.js` is not part of this change
  const origin = repo("origin", `git branch -m main trunk && git checkout -qb far && echo z > theirs.js && git add theirs.js && git commit -qm far && git update-ref refs/remotes/origin/trunk HEAD
    git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk && git checkout -q trunk && echo y > local.js && git add local.js && git commit -qm two`);
  kase("T2", "diff.md Target: with a clean tree the committed change is listed, against main and against the remote's own main branch; what the base got since is not",
    branch.code === 0 && branch.out.includes("feat.js") && origin.code === 0 && origin.out.includes("local.js") && !origin.out.includes("theirs.js"), [JSON.stringify(branch), JSON.stringify(origin)]);
  const clean = repo("clean");
  const nobase = repo("nobase", `${commit} && git branch -D main`);
  kase("T3", "diff.md Target: nothing changed gives no output and exit 0; a missing base branch is an error, not an empty answer",
    clean.code === 0 && clean.out.trim() === "" && nobase.code !== null && nobase.code !== 0, [JSON.stringify(clean), JSON.stringify(nobase)]);

  const noTarget = async (src, args) => {
    let calls = 0;
    try { await runScript(src, args, async () => { calls++; return { findings: [] }; }); return `ran, ${calls} agents`; }
    catch (e) { return calls === 0 ? String(e.message) : `threw after ${calls} agents`; }
  };
  const t4 = [await noTarget(DEEP_SRC, undefined), await noTarget(DEEP_SRC, {}), await noTarget(DEEP_SRC, { target: "  " })];
  kase("T4", "diff-deep.md: without a target the script stops before the first agent and says `nothing to review`", t4.every((m) => /nothing to review/.test(m)), t4);
  const t5 = [await noTarget(A11Y_SRC, undefined), await noTarget(A11Y_SRC, { toolFindings: "axe: x" })];
  kase("T5", "lens-a11y.md: without a target the script stops before the first agent and names args.target", t5.every((m) => /args\.target/.test(m)), t5);

  // ---- F1..F2: a failure the a11y tool reported and no lens repeats must still leave the script ----
  const L1 = "axe color-contrast: a.btn 4.54:1";
  const L2 = "axe image-alt: img.hero has no alt";
  const a11y = async (toolFindings, quoted) => {
    const agent = async (prompt, opts) => ({ findings: opts.label === "review:perceivable" && quoted
      ? [{ title: "t", detail: "d", where: "a.btn", severity: "high", confidence: "high", toolVerified: true, toolEvidence: quoted }] : [] });
    try { return (await runScript(A11Y_SRC, { target: "x", toolFindings }, agent)).out.toolOnly; } catch (e) { return `threw ${e.message}`; }
  };
  const f1 = { "text, one line quoted": await a11y(`${L1}\n\n${L2}\n`, `gate says: ${L1}`), "text, nothing quoted": await a11y(`${L1}\n${L2}`), "all quoted": await a11y(L1, L1), "not supplied": await a11y(undefined) };
  kase("F1", "lens-a11y.md: a tool-gate line no finding quotes comes back in `toolOnly`; a quoted one does not; without tool output the list is empty",
    JSON.stringify(Object.values(f1)) === JSON.stringify([[L2], [L1, L2], [], []]), [JSON.stringify(f1)]);
  const obj = { violations: [{ id: "image-alt" }] };
  const f2 = { "array, first entry quoted": await a11y([{ id: "a" }, { id: "b" }], '{"id":"a"}'), object: await a11y(obj) };
  kase("F2", "lens-a11y.md: the entries of an array count one by one, an object comes back whole",
    JSON.stringify(Object.values(f2)) === JSON.stringify([['{"id":"b"}'], [JSON.stringify(obj)]]), [JSON.stringify(f2)]);
  kase("F3", "lens-a11y.md prose: says what to do with `toolOnly`", /`toolOnly`/.test(section(A11Y, "## After the workflow returns", "## Confidence")));

  // ---- D1..D2: deepinit's check must not call a handwritten or a foreign AGENTS.md broken ----
  const INIT = read("deepinit/SKILL.md");
  const check = block(section(INIT, "## Validate before reporting", "\n## "), "bash");
  const tree = path.join(TMP, "tree");
  const gen = "<!-- Generated: 2026-01-01 | Updated: 2026-01-01 -->\n# x\n";
  for (const [f, t] of Object.entries({ "AGENTS.md": gen, "src/AGENTS.md": `<!-- Parent: ../AGENTS.md -->\n${gen}`, "lib/AGENTS.md": gen, "my dir/AGENTS.md": gen,
    "docs/AGENTS.md": "# Our rules, by hand\n", "node_modules/x/AGENTS.md": gen, "vendor/y/AGENTS.md": gen })) put(path.join(tree, f), t);
  const d1 = sh(check, tree);
  const hits = lines(d1.out).filter((l) => l.startsWith("./")).sort();
  kase("D1", "deepinit: the check lists the generated files without a parent tag (the root is the known one), and neither a handwritten file nor one in node_modules or vendor",
    check !== "" && hits.join("|") === "./AGENTS.md|./lib/AGENTS.md|./my dir/AGENTS.md", [`listed: ${hits.join(" | ") || "(nothing)"} ; exit ${d1.code} ${d1.err.slice(0, 200)}`]);
  const step1 = flat(section(INIT, "1. **Map the tree.**", "2. **Order by depth**"));
  const named = [...step1.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((n) => n !== "researcher").sort();
  const excluded = ((/--exclude-dir=\{([^}]*)\}/.exec(check) || [, ""])[1]).split(",").filter(Boolean).sort();
  kase("D2", "deepinit: the check leaves out exactly the directories step 1 leaves out", excluded.length > 0 && named.join() === excluded.join(), [`step 1: ${named.join()}`, `check:  ${excluded.join()}`]);

  // ---- C1: the lens takes the number and the scope of its rules from the register ----
  const lens = section(read("review/references/lens-contract.md"), "## Get the rules from the register", "\n**Do not paste");
  const reg = path.join(TMP, "home");
  put(path.join(reg, "00_projects/vault/contract/rules.yaml"), "rules:\n- {id: a.one, class: judgment, text: first}\n- {id: b.two, class: judgment, text: second, scope: vault}\n- {id: c.three, class: invariant, text: third}\n");
  if (spawnSync("python3", ["-c", "import yaml"]).status !== 0) { skipped++; console.log("skip C1 python3 has no yaml module"); } else {
    const c1 = sh(block(lens, ""), TMP, { HOME: reg });
    kase("C1", "lens-contract.md: the command prints every judgment rule, its scope, and how many there are",
      c1.code === 0 && /a\.one/.test(c1.out) && /b\.two.*vault/.test(c1.out) && !/c\.three/.test(c1.out) && /\b2 judgment rules\b/.test(c1.out), [JSON.stringify(c1)]);
  }

  // ---- P1..P4: interactive. Every call is a new shell: a pane id kept in a variable is empty there, and tmux reads
  // `-t ""` as the active pane. The shim sends every tmux command of the skill to a server of our own. ----
  const PTY = read("interactive/SKILL.md");
  const real = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  if (!real) { skipped += 4; console.log("skip P1..P4 tmux is not installed"); } else {
    const run = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`; // not TMPDIR: a socket path has about 100 characters
    const sock = fs.mkdtempSync(path.join(fs.existsSync(run) ? run : os.tmpdir(), "skt-"));
    put(path.join(TMP, "bin/tmux"), `#!/bin/sh\nexec '${real}' -L k -f /dev/null "$@"\n`);
    fs.chmodSync(path.join(TMP, "bin/tmux"), 0o755);
    const env = { PATH: `${path.join(TMP, "bin")}:${process.env.PATH}`, TMUX_TMPDIR: sock, TMUX: "", TMUX_PANE: "", PANE: "",
      HOME: path.join(TMP, "user-home"), HISTFILE: "" }; // the shells in the panes write a history: never the real one
    const mux = (cmd) => sh(cmd, TMP, env);
    const wait = (cmd, re) => { for (let i = 0; i < 50; i++) { const r = mux(cmd); if (re.test(r.out)) return r.out.trim(); sh("sleep 0.1"); } return mux(cmd).out.trim(); };
    try {
      mux("tmux new-session -ds user -x 120 -y 30 bash"); // the user's own window: nothing of the skill may land here
      const rungs = block(section(PTY, "## Rungs 1–5", "## Send, poll, finish"), "sh");
      const send = section(PTY, "## Send, poll, finish", "\n## Notes");
      const cmds = (re) => [...send.matchAll(re)].map((m) => m[0]);
      const SEND = cmds(/tmux send-keys [^\n]*? Enter/g);
      const POLL = cmds(/tmux capture-pane [^\n`]*/g);
      const KILL = cmds(/tmux kill-pane [^\n`]*/g);

      const verbatim = [...SEND, ...KILL].map((c) => mux(c.replace("<cmd>", "echo HIT")));
      const after = wait("tmux capture-pane -pt user -S -100", /HIT/);
      const alive = mux("tmux list-panes -a -F '#{session_name}'").out.trim();
      kase("P1", "interactive: send and kill, run as they stand in a new shell, reach no pane: the user's active pane gets no key and stays open",
        SEND.length > 0 && KILL.length > 0 && !after.includes("HIT") && alive === "user", [`exit codes ${verbatim.map((r) => r.code)} ; pane shows: ${JSON.stringify(after.slice(-200))} ; sessions left: ${alive || "(none)"}`]);
      if (alive !== "user") mux("tmux new-session -ds user -x 120 -y 30 bash");

      const rung = (n) => mux(section(`${rungs}\n\n`, `# ${n} `, "\n\n").split("\n").slice(1).join("\n"));
      const others = [1, 3].map(rung);
      for (const r of others) { const m = /^%\d+/.exec(r.out); if (m) mux(`tmux kill-pane -t '${m[0]}'`); }
      const made = rung(5);
      const id = made.out.trim();
      kase("P2", "interactive rungs 1, 3 and 5: the command prints the pane id (rung 3 also the session), ready to be typed into the next call",
        /^%\d+$/.test(id) && /^%\d+$/.test(others[0].out.trim()) && /^%\d+ user$/.test(others[1].out.trim()), [JSON.stringify([...others, made])]);

      const fill = (c, n, cmd) => (c || "").split("<pane>").join(id).split("<n>").join(String(n)).split("<cmd>").join(cmd);
      mux(fill(SEND[0], 1, "true"));
      const one = wait(fill(POLL[0], 1), /=\d/);
      const early = mux(fill(POLL[0], 2)).out.trim(); // the second command has not been sent yet
      mux(fill(SEND[0], 2, "false"));
      const two = wait(fill(POLL[0], 2), /=\d/);
      kase("P3", "interactive: the marker belongs to one command: 0 for the first, nothing for the second until it ran, then 1",
        /=0$/.test(one) && early === "" && /=1$/.test(two), [`first: ${JSON.stringify(one)} ; second before it ran: ${JSON.stringify(early)} ; second: ${JSON.stringify(two)}`]);
      const inPane = mux(`tmux capture-pane -pt '${id}' -S -100`).out;
      const kill = mux(fill(KILL[0], 2));
      kase("P4", "interactive: with the id typed in, kill-pane closes that pane and only that one",
        /^%\d+$/.test(id) && kill.code === 0 && mux("tmux list-panes -a -F '#{session_name}'").out.trim() === "user", [JSON.stringify(kill), inPane.slice(-200)]);
    } finally { mux("tmux kill-server"); fs.rmSync(sock, { recursive: true, force: true }); }
  }

  console.log(`${total} cases, ${red} red, ${skipped} skipped`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(2); });
