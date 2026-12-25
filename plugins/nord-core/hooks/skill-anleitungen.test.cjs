#!/usr/bin/env node
// skill-anleitungen.test.cjs — do the commands and scripts in the skill texts do what the text around them says?
// Run: node skill-anleitungen.test.cjs   (from plugins/nord-core/hooks, or by path)
//
// Review r-skills-rest (2026-12-24). An agent follows a skill to the letter, so the cases take the command or the
// script block OUT of the text and run it: git blocks in a probe repo, tmux commands against a server of our own,
// Workflow scripts under workflow-harness.cjs with a stub agent(). V1, V3, N11, N17 and N19..N22 read phrases; that is all
// a table or a rule allows.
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
const item = (text) => text.replace(/^   /gm, ""); // the body of a numbered list item, without its indent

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

  // ---- T1..T3, T6, T7: the target. A new file is in no diff, a committed branch is in no `git diff HEAD`. ----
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

  const mixed = repo("mixed", `${commit} && echo 2 >> old.txt && echo n > notes.txt`);
  // the text names the command that shows the change itself; it must cover the same three
  const shown = /review `(git diff [^\n]*?)`/.exec(section(DIFF, "## Target", "\n## General pass"));
  const text = shown ? sh(`${target.split("\n")[0]}\n${shown[1].replace("<base>", '"$base"')}`, path.join(TMP, "mixed")) : { code: null, out: "" };
  kase("T6", "diff.md Target: a stray new file or an uncommitted change does not hide what the branch committed, neither in the list nor in the diff it says to review",
    mixed.code === 0 && ["feat.js", "old.txt", "?? notes.txt"].every((f) => mixed.out.includes(f)) && text.code === 0 && text.out.includes("feat.js") && text.out.includes("old.txt"), [JSON.stringify(mixed), JSON.stringify(shown && shown[1]), JSON.stringify(text)]);
  kase("T7", "diff.md Target: says that an error is `could not run` and not an empty target", /\*\*An error\*\*[^\n]*could not run[^\n]*Never "nothing to review"/.test(section(DIFF, "## Target", "\n## General pass")));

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
    put(path.join(TMP, "bin/tmux"), `#!/bin/sh\nexec '${real}' -f /dev/null "$@"\n`);
    fs.chmodSync(path.join(TMP, "bin/tmux"), 0o755);
    const env = { PATH: `${path.join(TMP, "bin")}:${process.env.PATH}`, TMUX_TMPDIR: sock, TMUX: "", TMUX_PANE: "", PANE: "",
      HOME: path.join(TMP, "user-home"), HISTFILE: "" }; // the shells in the panes write a history: never the real one
    const server = path.join(sock, `tmux-${process.getuid()}`, "default");
    fs.mkdirSync(path.dirname(server), { mode: 0o700 });
    // The skill names the server of the user by its path; never the real one.
    const mux = (cmd) => sh(cmd.split("/tmp/tmux-$(id -u)/default").join(server), TMP, env);
    const wait = (cmd, re) => { for (let i = 0; i < 50; i++) { const r = mux(cmd); if (re.test(r.out)) return r.out.trim(); sh("sleep 0.1"); } return mux(cmd).out.trim(); };
    try {
      mux("tmux new-session -ds user -x 120 -y 30 bash"); // the user's own window: nothing of the skill may land here
      const rungs = block(section(PTY, "## Rungs 1–5", "## Send, poll, finish"), "sh");
      const send = section(PTY, "## Send, poll, finish", "\n## Notes");
      const cmds = (re) => [...send.matchAll(re)].map((m) => m[0]);
      const SEND = cmds(/tmux -S <socket> send-keys [^\n]*? Enter/g);
      const POLL = cmds(/tmux -S <socket> capture-pane [^\n`]*/g);
      const KILL = cmds(/tmux -S <socket> kill-pane [^\n`]*/g);

      const verbatim = [...SEND, ...KILL].map((c) => mux(c.replace("<cmd>", "echo HIT")));
      const after = wait("tmux capture-pane -pt user -S -100", /HIT/);
      const alive = mux("tmux list-panes -a -F '#{session_name}'").out.trim();
      kase("P1", "interactive: send and kill, run as they stand in a new shell, reach no pane: the user's active pane gets no key and stays open",
        SEND.length > 0 && KILL.length > 0 && !after.includes("HIT") && alive === "user", [`exit codes ${verbatim.map((r) => r.code)} ; pane shows: ${JSON.stringify(after.slice(-200))} ; sessions left: ${alive || "(none)"}`]);
      if (alive !== "user") mux("tmux new-session -ds user -x 120 -y 30 bash");

      const rung = (n) => mux(section(`${rungs}\n\n`, `# ${n} `, "\n\n").split("\n").slice(1).join("\n"));
      const others = [1, 3].map(rung);
      for (const r of others) { const m = /%\d+/.exec(r.out); if (m) mux(`tmux kill-pane -t '${m[0]}'`); }
      const made = rung(5);
      const [where, id] = made.out.trim().split(/\s+/);
      const printed = (r, more) => new RegExp(`^${server} %\\d+${more}`).test(r.out.trim());
      kase("P2", "interactive rungs 1, 3 and 5: the command prints the socket and the pane id (rung 3 also the session, rung 5 the attach command), ready to be typed into the next call",
        printed(others[0], "$") && printed(others[1], " user$") && printed(made, `\ntmux -S ${server} attach -t nord-run-\\d+$`), [JSON.stringify([...others, made])]);

      const fill = (c, n, cmd) => (c || "").split("<socket>").join(where).split("<pane>").join(id).split("<n>").join(String(n)).split("<cmd>").join(cmd);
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

  // ---- N1..N16: the texts of review --lens a11y, --scope repo --deep and --scope diff --deep (review r-skills-ende, 2026-12-24) ----
  // No case reaches the network: `npx` and `nw` are shims that write where the real tools write and note how they were called.
  const TOOL = read("review/references/lens-a11y/tooling.md");
  const LIST = read("review/references/lens-a11y/wcag-bitv-checklist.md");
  const LANE = read("review/references/repo-deep/security-lane.md");
  const MODES = read("review/references/diff-deep/modes.md");
  const shims = path.join(TMP, "shims");
  const calls = path.join(TMP, "calls.log");
  put(calls);
  put(path.join(shims, "npx"), `#!/bin/bash
echo "npx $*" >> '${calls}'
for a in "$@"; do
  case "$prev" in --save|-s) save=$a;; --dir|-d) dir=$a;; esac
  case "$a" in --output-path=*) out=\${a#*=};; esac
  prev=$a
done
[ -z "$save" ] || { mkdir -p "\${dir:-.}"; echo '{}' > "\${dir:-.}/$save"; }
[ -z "$out" ] || echo '{}' > "$out"
echo '{}'
`);
  put(path.join(shims, "nw"), `#!/bin/bash\necho "nw $*" >> '${calls}'\nmkdir -p "\${3:-./pixel-tiles}" && echo x > "\${3:-./pixel-tiles}/1.jpg"\n`);
  for (const f of ["npx", "nw"]) fs.chmodSync(path.join(shims, f), 0o755);
  const shimmed = { PATH: `${shims}:${process.env.PATH}`, CLAUDE_PLUGIN_ROOT: "", HOME: path.join(TMP, "user-home") };
  const mdFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? mdFiles(path.join(dir, e.name)) : /\.(md|js)$/.test(e.name) ? [path.join(dir, e.name)] : []);
  const REVIEW = path.join(ROOT, "skills/review");

  // N1: a name nobody has registered can be registered by anybody, and `npx --yes` runs it. The list is what the registry had on 2026-12-24.
  const known = ["http-server", "@axe-core/cli", "pa11y", "lighthouse", "skills"];
  const packages = mdFiles(path.join(ROOT, "skills")).flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/\bnpx\s+(?:-\S+\s+)*(@?[\w][\w./-]*)/g)].map((m) => ({ f: path.relative(ROOT, f), p: m[1] })));
  kase("N1", "no skill text calls a package through npx that is not on the list of packages known to exist",
    packages.length > 0 && packages.every((x) => known.includes(x.p)), packages.filter((x) => !known.includes(x.p)).map((x) => `${x.f}: ${x.p}`));
  const pair = block(section(TOOL, "## Contrast", "\n## "), "bash");
  const ratio = (a, b) => sh(pair.replace(/"#[0-9a-fA-F]{6}" "#[0-9a-fA-F]{6}"/, `"${a}" "${b}"`), TMP, shimmed).out.trim();
  const n2 = [ratio("#333333", "#ffffff"), ratio("#ffffff", "#767676"), ratio("#058a24", "#ffffff")];
  kase("N2", "tooling.md: the contrast command prints the ratio, in either order, and cuts it off: 4.499 is 4.49 and fails 4.5",
    n2.join() === "12.63,4.54,4.49", [JSON.stringify(n2)]);

  // N3: run every command of the tool gate in a project that has a pa11y configuration
  const proj = path.join(TMP, "proj");
  const scratch = path.join(TMP, "scratch");
  fs.mkdirSync(scratch);
  put(path.join(proj, "pa11y.json"), '{"ignore":["notice"]}\n');
  const blocks = [...TOOL.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]).filter((b) => /\bnpx\b|\bnw\b/.test(b));
  const ran = blocks.map((b) => sh(b.split("<URL>").join("http://page.example/").split("<scratch>").join(scratch), proj, shimmed));
  const left = fs.readdirSync(proj).join();
  const conf = fs.readFileSync(path.join(proj, "pa11y.json"), "utf8");
  const reports = fs.readdirSync(scratch).sort();
  const noted = lines(fs.readFileSync(calls, "utf8"));
  kase("N3", "tooling.md: the commands of the tool gate leave the project and its pa11y.json as they were; the reports are in the scratch directory",
    blocks.length > 0 && ran.every((r) => r.code === 0) && left === "pa11y.json" && conf.includes("notice") && ["axe", "pa11y", "lh"].every((n) => reports.some((r) => r.startsWith(n))),
    [`in the project: ${left} ; pa11y.json: ${JSON.stringify(conf)} ; in the scratch directory: ${reports.join() || "(nothing)"} ; exit codes ${ran.map((r) => r.code)}`]);
  const axe = noted.filter((c) => c.includes("@axe-core/cli"));
  kase("N4", "tooling.md: every axe command asks for the wcag22aa rules, which are off without the tag (target-size is one)",
    axe.length > 0 && axe.every((c) => /--tags \S*\bwcag22aa\b/.test(c)), axe);
  const tilesAt = section(TOOL, "## Rendered tiles", "\n## ");
  kase("N5", "tooling.md: `nw` is called by its name, writes the tiles to the scratch directory, and a machine without it is a gap, not a pass",
    noted.some((c) => c.startsWith(`nw pixel http://page.example/ ${scratch}`)) && !TOOL.includes("CLAUDE_PLUGIN_ROOT") && /command -v nw/.test(tilesAt) && /coverage_gap/.test(tilesAt),
    [`calls: ${noted.filter((c) => c.startsWith("nw")).join(" | ") || "(none)"}`, flat(tilesAt).slice(0, 400)]);

  // N6: the server. The folder the command runs in holds another page of the same name.
  const serve = section(TOOL, "## Get a rendered page first", "\n## ");
  const start = block(serve, "bash");
  const site = path.join(TMP, "site");
  const other = path.join(TMP, "other");
  put(path.join(site, "p.html"), "<p>right</p>\n");
  put(path.join(other, "p.html"), "<p>wrong</p>\n");
  const port = await new Promise((done) => { const s = require("net").createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => done(p)); }); });
  const up = (dir) => sh(start.split("8080").join(String(port)).split("<dir>").join(dir).split("<file>").join("p.html").split("<scratch>").join(scratch), other, shimmed);
  const pids = new Set();
  const pidOf = (r) => { const m = /\bpid (\d+)/.exec(r.out); if (m) pids.add(Number(m[1])); return m ? m[1] : ""; };
  const get = (host) => sh(`curl -s -m 5 http://${host}:${port}/p.html`, TMP);
  try {
    const first = up(site);
    const pid = pidOf(first);
    const served = get("127.0.0.1").out;
    const elsewhere = get("127.0.0.2"); // the same machine, another address: a server on all interfaces answers here
    kase("N6", "tooling.md: the server command serves <dir> and not the current folder, answers 200, prints its pid, and listens on 127.0.0.1 only",
      first.code === 0 && /\b200\b/.test(first.out) && pid !== "" && served.includes("right") && elsewhere.code !== 0,
      [JSON.stringify(first), `served: ${JSON.stringify(served)} ; 127.0.0.2: exit ${elsewhere.code}`]);
    const second = up(other); // the port is taken by a server of another folder
    pidOf(second);
    kase("N7", "tooling.md: if another server holds the port, the command fails instead of passing off the foreign page as the one under review",
      start !== "" && first.code === 0 && second.code !== 0, [JSON.stringify(second)]);
    const stop = (/`(kill [^`]*)`/.exec(serve) || [, ""])[1];
    const stopped = sh(stop.replace("<pid>", pid), TMP);
    const asked = []; // the exit codes of curl: the last one is not 0 as soon as nobody listens
    const until = Date.now() + 10000;
    do { asked.push(get("127.0.0.1").code); } while (asked.at(-1) === 0 && Date.now() < until && sh("sleep 0.1"));
    const gone = pid !== "" && asked.at(-1) !== 0;
    kase("N8", "tooling.md: the server is stopped by its pid; the npx variant is bound to 127.0.0.1 too", stop !== "" && stopped.code === 0 && gone && /http-server <dir> [^`]*-a 127\.0\.0\.1/.test(serve), [`${stop || "(no kill command)"} ; pid ${pid || "(none printed)"} ; exit ${stopped.code} ${stopped.err.trim()} ; curl after it: ${asked.length} times, last exit ${asked.at(-1)} ; port free again: ${gone}`]);
  } finally { for (const p of pids) { try { process.kill(p); } catch { /* already gone */ } } }

  // N9: WCAG 2.2, every criterion of level A and AA (https://www.w3.org/TR/WCAG22/, read 2026-12-24). 4.1.1 is obsolete and removed.
  const A = "1.1.1 1.2.1 1.2.2 1.2.3 1.3.1 1.3.2 1.3.3 1.4.1 1.4.2 2.1.1 2.1.2 2.1.4 2.2.1 2.2.2 2.3.1 2.4.1 2.4.2 2.4.3 2.4.4 2.5.1 2.5.2 2.5.3 2.5.4 3.1.1 3.2.1 3.2.2 3.2.6 3.3.1 3.3.2 3.3.7 4.1.2".split(" ");
  const AA = "1.2.4 1.2.5 1.3.4 1.3.5 1.4.3 1.4.4 1.4.5 1.4.10 1.4.11 1.4.12 1.4.13 2.4.5 2.4.6 2.4.7 2.4.11 2.5.7 2.5.8 3.1.2 3.2.3 3.2.4 3.3.3 3.3.4 3.3.8 4.1.3".split(" ");
  const official = [...A.map((n) => `${n} A`), ...AA.map((n) => `${n} AA`)].sort();
  const entries = [...section(LIST, "## Principle 1", "## Bürgernähe").matchAll(/\*\*(★ )?(\d\.\d\.\d+) [^*]*\((A{1,3})\)\*\*/g)].map((m) => ({ star: !!m[1], sc: `${m[2]} ${m[3]}` }));
  const listed = entries.map((e) => e.sc).sort();
  kase("N9", `wcag-bitv-checklist.md: the ${official.length} criteria of WCAG 2.2 A and AA, each once, each with its level, none besides`,
    official.length === 55 && listed.join() === official.join(), [`missing: ${official.filter((x) => !listed.includes(x)).join(", ") || "-"} ; not in WCAG 2.2 A/AA: ${listed.filter((x) => !official.includes(x)).join(", ") || "-"}`]);
  const stars = entries.filter((e) => e.star).map((e) => e.sc.split(" ")[0]).sort().join();
  kase("N10", "wcag-bitv-checklist.md: the star is on the six A/AA criteria that are new in 2.2 and on no other", stars === "2.4.11,2.5.7,2.5.8,3.2.6,3.3.7,3.3.8", [stars]);
  const law = flat(section(LIST, "# WCAG 2.2 AA", "## Principle 1"));
  kase("N11", "wcag-bitv-checklist.md: BITV 2.0 binds the federal bodies and names no standard itself; the version of EN 301 549 that counts is V3.2.1 with WCAG 2.1 AA, dated",
    /§ 12a BGG/.test(law) && /V3\.2\.1/.test(law) && /WCAG 2\.1 AA/.test(law) && /2026-12/.test(law) && !/German public bodies are bound|BITV 2\.0\*\*, which references|required under the/.test(law), [law]);
  const tool = section(LIST, "| Tool-decidable", "\n\n").split("\n").pop().split("|");
  kase("N12", "wcag-bitv-checklist.md: 1.4.11 is a judgement and duplicate IDs are not tool-decidable, because axe has no active rule for either",
    tool.length > 2 && !/1\.4\.11|duplicate/i.test(tool[1]) && /1\.4\.3/.test(tool[1]) && /1\.4\.11/.test(tool[2]), tool);

  // N13: the agent sits in the project under review: a file of a skill is out of its reach unless the prompt says how to get to the skill's folder.
  const SKILLS = path.join(ROOT, "skills");
  const prompts = [];
  const note = (answer) => async (p, opts) => { prompts.push({ label: opts.label, p }); return answer(opts.label); };
  const f = { title: "t", detail: "d", where: "x", severity: "high", confidence: "high", file: "a.js", line: 1 };
  await runScript(DEEP_SRC, { target: "x" }, note((l) => l.startsWith("review:") ? { findings: [f] } : held));
  await runScript(A11Y_SRC, { target: "x" }, note((l) => l.startsWith("review:") ? { findings: [f] } : held));
  const vitals = { archetype: "frontend", languages: [], loc: 1, demographics: { contributors_90d: 1 } };
  await runScript(read("review/references/repo-deep/audit.workflow.js"), { path: "/no/such/repo", skills: SKILLS, extraLanes: ["a11y", "bundle", "i18n", "compliance", "ml", "embedded"] },
    note((l) => l === "vitals" ? vitals : l.startsWith("find:") ? { lane: l.slice(5), summary: "s", findings: [], skipped: [] } : l === "blast-radius" ? { hotspots: [] } : { summary_markdown: "# s" }));
  const own = mdFiles(path.join(ROOT, "skills")).map((x) => path.relative(path.join(ROOT, "skills"), x)).filter((x) => x.includes("/references/"));
  const refs = prompts.flatMap(({ label, p }) => p.split("\n").flatMap((line) => [...line.matchAll(/[\w./-]+\.(?:md|js)\b/g)].map((m) => m[0])
    .filter((name) => name.startsWith(SKILLS) || own.some((x) => x.endsWith(`/${name.replace(/^(\.\.?\/)+/, "")}`))).map((name) => ({ label, name, line }))));
  const reach = (r) => { if (r.name.startsWith(SKILLS)) return fs.existsSync(r.name); const s = /skill `nord-core:([\w-]+)`/.exec(r.line); return !!s && /under the base directory it names/.test(r.line) && own.includes(`${s[1]}/${r.name}`); };
  const inSkills = (label, ...files) => files.map((f) => [label, path.join(SKILLS, f)]);
  const wants = [...inSkills("find:security", "review/references/lens-security.md", "review/references/repo-deep/security-lane.md"), ...inSkills("find:code-quality", "review/references/diff.md"), ...inSkills("find:tests", "implement/references/test-strategy.md"), ...["perceivable", "operable", "understandable", "robust"].map((k) => [`review:${k}`, "references/lens-a11y/wcag-bitv-checklist.md"])];
  kase("N13", "every prompt under review/ that names a file of a skill gives its whole path, or the skill to load and the path under its base directory; the three lanes with a reference and the four WCAG lenses get theirs, and no lane loads a whole skill for it",
    !prompts.some((x) => x.label.startsWith("find:") && /Skill tool/.test(x.p)) && refs.every(reach) && wants.every(([l, n]) => refs.some((r) => r.label === l && r.name === n)),
    [...prompts.filter((x) => x.label.startsWith("find:") && /Skill tool/.test(x.p)).map((x) => `loads a skill: ${x.label}`), ...refs.filter((r) => !reach(r)).map((r) => `out of reach: ${r.label} ${r.name}`), ...wants.filter(([l, n]) => !refs.some((r) => r.label === l && r.name === n)).map(([l, n]) => `not named: ${l} ${n}`)]);

  // N14..N16: security-lane.md. The agent does not sit in the tree under review: every command names it.
  const elsewhere = path.join(TMP, "else where"); fs.mkdirSync(elsewhere);
  sh("git init -q", elsewhere);
  const hunt = (d) => { const b = block(item(section(LANE, "1. **Git-history", "\n2. **")), "bash"); return b === "" ? { code: null, out: "", err: "no ```bash block in item 1" } : sh(b.split("<path>").join(d), elsewhere, { LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }); };
  const KEY = `AKIA${"Q".repeat(16)}`; // built here, so that no scanner takes this file for a leak
  const PEM = `-----BEGIN OPENSSH PRIVATE ${"KEY"}-----`;
  const vault = repo("secrets", `git checkout -qb side && echo 'id = "${KEY}"' > a.cfg && git add a.cfg && git commit -qm in && git rm -q a.cfg && git commit -qm out
    printf 'password gr\\374n\\n' > latin1.txt && git add latin1.txt && git commit -qm latin # a hit that is not UTF-8: grep without -a leaves the line out
    git checkout -q main && git checkout -qb keys && echo '${PEM}' > k.pem && git add k.pem && git commit -qm k && git checkout -q main
    git checkout -qb m1 && echo a > m.txt && git add m.txt && git commit -qm m1 && git checkout -q main && git merge -q --no-ff --no-commit m1 && echo 'api_key = evil-merge' > e.cfg && git add e.cfg && git commit -qm merge`);
  const found = hunt(path.join(TMP, "secrets"));
  const none = hunt(path.join(TMP, "clean"));
  put(path.join(TMP, "norepo/x"));
  const broken = hunt(path.join(TMP, "norepo"));
  kase("N14", "security-lane.md: the history search finds an AWS key deleted on another branch, a private key, a line that is not UTF-8, and a secret that came in with a merge commit; no hit is exit 0 without output, and a git error is an error",
    vault.code === 0 && found.code === 0 && found.out.includes(KEY) && found.out.includes(PEM) && found.out.includes("evil-merge") && found.out.includes("+password gr") && none.code === 0 && none.out === "" && broken.code !== null && broken.code !== 0,
    [`found: ${JSON.stringify(found).slice(0, 300)}`, `nothing there: ${JSON.stringify(none)}`, `no repository: exit ${broken.code} ${broken.err.slice(0, 120)}`]);
  const now = block(item(section(LANE, "2. **Current-code", "\n3. **")), "bash");
  put(path.join(TMP, "tree2/src/a.cfg"), `id = "${KEY}"\n${PEM}\n`);
  put(path.join(TMP, "tree2/node_modules/x/b.cfg"), `id = "${KEY}"\n`);
  const cur = sh(now.split("<path>").join(path.join(TMP, "tree2")), elsewhere);
  kase("N15", "security-lane.md: the search in the current code finds both kinds of key and leaves node_modules out", now !== "" && lines(cur.out).length === 2 && cur.out.includes(KEY) && cur.out.includes(PEM), [JSON.stringify(cur)]);
  const lanePrompts = prompts.filter((x) => x.label.startsWith("find:"));
  kase("N23", "audit.workflow.js: every lane is told to name the tree under review in each command, because it does not sit in it; security-lane.md does so for ast-grep and the audit tools",
    lanePrompts.length > 12 && lanePrompts.every((x) => x.p.includes("git -C '/no/such/repo'") && x.p.includes("cd '/no/such/repo' && ")) && /ast-grep run [^`]*'<path>'`/.test(LANE) && /`cd '<path>' && npm audit`/.test(LANE),
    lanePrompts.filter((x) => !x.p.includes("git -C '/no/such/repo'")).map((x) => x.label));
  const inject = section(LANE, "3. **Structural", "4. **");
  if (spawnSync("ast-grep", ["--version"]).status !== 0) { skipped++; console.log("skip N16 ast-grep is not installed"); } else {
    const probe = ['cp.exec("ls " + dir);', "exec(`ls ${dir}`);", 'db.query("SELECT " + id);', "db.query(`SELECT ${id}`, cb);", "query(sql + id);", "el.innerHTML = name;"];
    put(path.join(TMP, "probe/p.js"), probe.join("\n") + "\n");
    const patterns = [...inject.matchAll(/`([^`]*\$[^`]*)`/g)].map((m) => m[1]).filter((p) => /exec|query|innerHTML/.test(p));
    const hit = new Set(patterns.flatMap((p) => { const r = spawnSync("ast-grep", ["run", "-p", p, "-l", "js", "--json=compact", "p.js"], { cwd: path.join(TMP, "probe"), encoding: "utf8" }); return JSON.parse(r.stdout || "[]").map((m) => m.range.start.line); }));
    kase("N16", "security-lane.md: the ast-grep patterns match method calls and template strings, not only a bare call with one `+`",
      hit.size === probe.length, [`patterns: ${patterns.join(" | ")}`, `missed: ${probe.filter((_, i) => !hit.has(i)).join(" | ")}`]);
  }
  // N17..N18: phrases; the audit tools and their databases need the network
  const deps = flat(section(LANE, "4. **Dependency audit**", "5. **"));
  const lane4 = (prompts.find((x) => x.label === "find:deps") || { p: "" }).p;
  const bare = (t) => /`pip-audit`(?! (gives|and `govulncheck` give))/.test(t);
  kase("N17", "security-lane.md and the dependency lane: pip-audit gets the project as its target, a hit without a severity is reported as unrated, a missing tool goes into `skipped`, and the untrusted tree is named",
    [deps, flat(section(lane4, "## Lane: Dependencies", "\0"))].every((t) => /pip-audit -r/.test(t) && !bare(t) && /unrated/.test(t) && /skipped/.test(t) && /trust/.test(t)), [deps, flat(section(lane4, "## Lane: Dependencies", "\0")).slice(0, 700)]);
  // OWASP Top 10:2025, https://owasp.org/Top10/2025/, read 2026-12-24
  const top = ["Broken Access Control", "Security Misconfiguration", "Software Supply Chain Failures", "Cryptographic Failures", "Injection", "Insecure Design", "Authentication Failures", "Software or Data Integrity Failures", "Security Logging and Alerting Failures", "Mishandling of Exceptional Conditions"];
  const a01 = [...LANE.matchAll(/^\s*- (A\d\d) ([^—(]+?)(?: \([^)]*\))? —/gm)].map((m) => `${m[1]} ${m[2]}`);
  kase("N18", "security-lane.md: the list is the OWASP Top 10:2025 and says so; repo-deep.md names the same edition",
    a01.join() === top.map((t, i) => `A${String(i + 1).padStart(2, "0")} ${t}`).join() && /OWASP Top 10:2025/.test(LANE) && /OWASP Top 10:2025/.test(read("review/references/repo-deep.md")), [a01.join(" | ")]);

  // N19..N21: the verdict and the flags of --scope diff --deep; N22 the spec template
  const hold = flat(section(MODES, "- **HOLD**", "\n\n"));
  const api = flat(section(MODES, "## API-Contract Review", "\0"));
  kase("N19", "modes.md and diff.md: HOLD and an appended CRITICAL mean REQUEST CHANGES",
    /REQUEST CHANGES/.test(hold) && /REQUEST CHANGES/.test(api.slice(api.indexOf("Flag any breaking change"))) && /HOLD/.test(row("REQUEST CHANGES")), [hold, api.slice(-300), row("REQUEST CHANGES")]);
  const planMode = flat(section(MODES, "## --plan Mode Protocol", "**Step 1"));
  kase("N20", "modes.md --plan: checks every claim against the source first, by Phase 2 of plan.md", /every claim/i.test(planMode) && /`plan\.md`/.test(planMode) && /Phase 2/.test(planMode) && /## Phase 2 — Verify every claim/.test(read("review/references/plan.md")), [planMode]);
  const fixes = [...mdFiles(REVIEW), path.join(ROOT, "hooks/nord-router.js"), path.resolve(ROOT, "../../README.md")]
    .flatMap((x) => fs.readFileSync(x, "utf8").split("\n").filter((l) => /--fix\b/.test(l.replace(/eslint --fix/g, ""))).map((l) => `${path.relative(ROOT, x)}: ${l.slice(0, 160)}`));
  kase("N21", "review is read-only: no text of the skill, the router or the README offers a --fix", fixes.length === 0, fixes);
  kase("N22", "spec-template.md has a place for the `pending approval` that spec.md Phase 5 asks for", /^- .*pending approval/m.test(read("plan/references/spec/spec-template.md")) && /Mark spec `pending approval`/.test(read("plan/references/spec.md")));

  // I1..I2: the skills that install a skill. A folder that was there before may hold files of the user.
  const probe = path.join(TMP, "skills-home");
  put(path.join(probe, ".claude/skills/mine/notes.md"), "mine\n");
  fs.symlinkSync("../../gone", path.join(probe, ".claude/skills/dangling"));
  for (const [id, name, ph, before] of [["I1", "install-skill", "<skill-dir>", "- Write `SKILL.md`"], ["I2", "search-skills", "<skill>", "Run `npx skills add"]]) {
    const t = read(`${name}/SKILL.md`);
    const look = (/`(ls -ld -- [^`]+)`/.exec(t) || [, ""])[1];
    const there = (x) => sh(look.split(ph).join(ph === "<skill>" ? x : `~/.claude/skills/${x}`), TMP, { HOME: probe }).code;
    const del = flat(section(t, "- `unsichtbare Zeichen der Klasse SPERRE`", "\n     - ") || section(t, "- `unsichtbare Zeichen der Klasse SPERRE`", "\n   - "));
    kase(id, `${name}: looks whether the skill is there before it writes; hidden characters found in one that was there: asks before it deletes`,
      look !== "" && t.indexOf(look) < t.indexOf(before) && there("mine") === 0 && there("dangling") === 0 && there("new") !== 0
        && /was there before/i.test(del) && /\bask\b/i.test(del.slice(0, del.indexOf("rm -r"))),
      [`command: ${look || "(none)"}`, del.slice(0, 400)]);
  }
  const fromPlan = flat(section(read("implement/SKILL.md"), "## B0b.", "\n## B1."));
  kase("B1", "implement/SKILL.md --from plan: another session's loop stops the start here too, before prd.json is written", /\*\*Another session's loop first\*\*/.test(fromPlan) && fromPlan.indexOf("Another session's loop first") < fromPlan.indexOf("turn each of its steps"), [fromPlan]);

  console.log(`${total} cases, ${red} red, ${skipped} skipped`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(2); });
