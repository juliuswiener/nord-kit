#!/usr/bin/env node
// research-ausfall.test.cjs — does `research` (codebase) say which agent gave no answer, and keep the rest?
// Run: node research-ausfall.test.cjs   (from plugins/nord-core/hooks, or by path)
//
// Ticket "skills-von-nord-core-verlieren-ergebnisse-still-...", audit r-kit-skills Nr. 4, 7, 10.
// The real script block of skills/research/references/codebase/workflow-invocation.md under workflow-harness.cjs.
//
// ponytail: parallel() in workflow-harness.cjs is our reading of the Workflow reference, not the runtime.

const fs = require("fs");
const path = require("path");
const { runScript } = require("./workflow-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const INVOCATION = read("skills/research/references/codebase/workflow-invocation.md");
const SRC = [...INVOCATION.matchAll(/```javascript\n([\s\S]*?)\n```/g)].map((m) => m[1]).find((b) => b.includes("export const meta")) || "";
const DOC = read("skills/research/references/codebase.md");

const STAGES = [1, 2, 3].map((id) => ({ id, name: `s${id}`, focus: "f", tier: "LOW", model: "haiku" }));

// `dead` maps an agent label to "null" or "throws".
async function go(dead = {}, args = {}) {
  const labels = [];
  const prompts = {};
  const agent = async (prompt, opts) => {
    const l = opts.label;
    labels.push(l);
    prompts[l] = prompt;
    if (dead[l]) { if (dead[l] === "throws") throw new Error("agent died"); return null; }
    if (l === "decompose") return { stages: STAGES };
    if (l.startsWith("investigate:")) {
      const id = Number(l.slice(-1));
      return { stageId: id, findings: [{ id: `${id}-1`, title: "t", evidence: [{ file: "/abs/a.js" }], confidence: "HIGH" }] };
    }
    return { verdict: "VERIFIED", verifiedIds: [], droppedIds: [], gaps: [] };
  };
  try { return { ...(await runScript(SRC, { goal: "G", sessionId: "S", ...args }, agent)).out, labels, prompts, threw: null }; }
  catch (e) { return { labels, prompts, threw: String(e && e.message || e) }; }
}

let red = 0;
let total = 0;
function kase(id, name, ok, detail = []) {
  total++;
  console.log(`${ok ? "ok  " : "FAIL"} ${id} ${name}`);
  if (!ok) { red++; for (const d of detail) console.log(`       ${d}`); }
}
const both = async (label) => ({ null: await go({ [label]: "null" }), throws: await go({ [label]: "throws" }) });
const show = (o) => Object.entries(o).map(([k, r]) => `${k}: threw=${r.threw} failed=${JSON.stringify(r.failed) || "(missing)"} findings=${JSON.stringify((r.findings || []).map((f) => f.id))}`);
const ids = (r) => (r.findings || []).map((f) => f.id).join();

(async () => {
  const clean = await go();
  kase("R0", "control: the script runs (decompose, 3 stages, cross-validate) and returns 3 findings with an empty `failed`",
    clean.labels.length === 5 && ids(clean) === "1-1,2-1,3-1" && Array.isArray(clean.failed) && clean.failed.length === 0, show({ clean }));

  const st = await both("investigate:s2");
  kase("R1", "a stage dead: the run ends with a result, the other findings are in it, `failed` names the stage",
    Object.values(st).every((r) => !r.threw && ids(r) === "1-1,3-1" && Array.isArray(r.failed) && r.failed.join() === "investigate:s2"), show(st));
  kase("R2", "a stage dead: the cross-validator is told it failed, not that it found 0",
    Object.values(st).every((r) => /Stage 2 \(s2[^\n]*FAILED/.test(r.prompts["cross-validate"] || "")),
    Object.entries(st).map(([k, r]) => `${k}: ${((r.prompts["cross-validate"] || "").match(/Stage 2[^\n]*/) || ["(no line)"])[0]}`));

  const cv = await both("cross-validate");
  kase("R3", "cross-validation dead: all findings come back, `verification` is null, `failed` names it",
    Object.values(cv).every((r) => !r.threw && ids(r) === "1-1,2-1,3-1" && r.verification === null && Array.isArray(r.failed) && r.failed.join() === "cross-validate"), show(cv));

  const dc = await both("decompose");
  kase("R4", "decomposition dead: the run returns instead of throwing, starts no further agent, `failed` names it",
    Object.values(dc).every((r) => !r.threw && r.labels.length === 1 && Array.isArray(r.failed) && r.failed.join() === "decompose"), show(dc));

  kase("R5", "codebase.md says what to do with `failed` (and that findings without cross-validation are not VERIFIED)",
    /`failed`/.test(DOC) && /NOT RUN/.test(DOC), []);

  // state.json is what `status` and `list` show later: a run with a dead agent must not stand there as complete
  const state = DOC.slice(DOC.indexOf("### 1. Write Session State"), DOC.indexOf("### 2. Present Findings"));
  kase("R8", "codebase.md: the state.json template fixes no status; the text says which result gives which",
    !/"status": "complete"/.test(state) && /"status": "<complete\|blocked>"/.test(state) && /"verification": \{ "status": "<passed\|failed\|pending>"/.test(state)
      && /`blocked`[^.]*`failed` is not empty/.test(state.replace(/\s+/g, " ")) && /`pending`[^.]*`verification: null`/.test(state.replace(/\s+/g, " ")), [state.slice(0, 300)]);

  // Every call is a new shell: the id has to be typed in, a variable of the block before is empty there.
  const { spawnSync } = require("child_process");
  const os = require("os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "research-"));
  const sh = (cmd) => spawnSync("bash", ["-c", cmd], { cwd: tmp, encoding: "utf8", env: { ...process.env, SESSION_ID: "" } });
  const bash = (from, to) => (/```bash\n([\s\S]*?)\n```/.exec(DOC.slice(DOC.indexOf(from), DOC.indexOf(to))) || [, ""])[1];
  const made = sh(bash("### 3. Session Directory", "## Workflow Invocation")).stdout.trim();
  const written = sh(bash("### 1. Write Session State", "### 2. Present Findings").split("\nEOF\n")[0].concat("\nEOF\n").split("<sessionId>").join(made));
  kase("R9", "codebase.md: the first block prints the id; with it typed in, the write block alone puts state.json into the folder of that session",
    /^research-\d{8}-[0-9a-f]{6}$/.test(made) && fs.existsSync(path.join(tmp, ".nord/research", made, "stages")) && fs.existsSync(path.join(tmp, ".nord/research", made, "state.json")) && !fs.existsSync(path.join(tmp, ".nord/research/state.json"))
      && !/\$SESSION_ID/.test(DOC.slice(DOC.indexOf("## Post-Pipeline Steps"))),
    [`printed: ${JSON.stringify(made)} ; in .nord/research: ${fs.existsSync(path.join(tmp, ".nord/research")) ? fs.readdirSync(path.join(tmp, ".nord/research")) : "(nothing)"} ; ${written.stderr}`]);
  fs.rmSync(tmp, { recursive: true, force: true });

  // ---- Nr. 7: the only way to continue a run is the Workflow tool's resumeFromRunId ----
  // A resume decomposes again and numbers the new stages 1..n, so skipping by old ids dropped new hypotheses.
  const old = await go({}, { resumeStages: [1] });
  kase("R6", "no stage is skipped by id: an arg `resumeStages` from an old session drops nothing",
    ids(old) === "1-1,2-1,3-1", show({ "resumeStages [1]": old }));
  const all = [INVOCATION, DOC, read("skills/research/references/codebase/troubleshooting.md")].join("\n");
  kase("R7", "the research texts name no way that does not exist: no `resumeStages`, no partial state written before cross-validation; they name resumeFromRunId and that it works in the same session only",
    !/resumeStages/.test(all) && !/Mid-Pipeline Checkpoint|MID-EXECUTION CHECKPOINT|BEFORE cross-validation/i.test(all) && /resumeFromRunId/.test(DOC) && /same session/i.test(DOC),
    [`resumeStages: ${/resumeStages/.test(all)}; checkpoint: ${/checkpoint/i.test(all)}; resumeFromRunId in codebase.md: ${/resumeFromRunId/.test(DOC)}`]);

  console.log(`${total} cases, ${red} red`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); process.exit(2); });
