#!/usr/bin/env node
// plan-ausfall.test.cjs — does the planning tournament say which agent gave no answer, and keep the rest?
// Run: node plan-ausfall.test.cjs   (from plugins/nord-core/hooks, or by path)
//
// The script block of skills/plan/references/plan.md under workflow-harness.cjs.
//
// ponytail: parallel() in workflow-harness.cjs is our reading of the Workflow reference, not the runtime.

const fs = require("fs");
const path = require("path");
const { runScript } = require("./workflow-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const DOC = fs.readFileSync(path.join(ROOT, "skills/plan/references/plan.md"), "utf8");
const SRC = (/```javascript\n([\s\S]*?)\n```/.exec(DOC) || [, ""])[1];
const LENSES = ["mvp-first", "risk-first", "architecture-first"];

// `dead` maps a label to "null" or "throws". The judge scores risk-first highest.
async function go(dead = {}) {
  const labels = [];
  const agent = async (prompt, opts) => {
    const l = opts.label;
    labels.push(l);
    if (dead[l]) { if (dead[l] === "throws") throw new Error("agent died"); return null; }
    if (l.startsWith("draft:")) return { taskRestatement: "t", outOfScope: [], summary: `plan of ${l.slice(6)}`, steps: ["s"] };
    if (l.startsWith("judge:")) return { onTask: true, onTaskReason: "r", score: l === "judge:risk-first" ? 9 : 5, complexityFit: 8 };
    return { taskRestatement: "t", outOfScope: [], summary: "merged", steps: ["s"] };
  };
  try { return { ...(await runScript(SRC, { task: "T" }, agent)).out, labels, threw: null }; }
  catch (e) { return { labels, threw: String(e && e.message || e) }; }
}

let red = 0;
let total = 0;
function kase(id, name, ok, detail = []) {
  total++;
  console.log(`${ok ? "ok  " : "FAIL"} ${id} ${name}`);
  if (!ok) { red++; for (const d of detail) console.log(`       ${d}`); }
}
const both = async (label) => ({ null: await go({ [label]: "null" }), throws: await go({ [label]: "throws" }) });
const show = (o) => Object.entries(o).map(([k, r]) => `${k}: threw=${r.threw} failed=${JSON.stringify(r.failed) || "(missing)"} winner=${r.winningLens} ranked=${JSON.stringify((r.ranked || []).map((x) => x.lens))} unjudged=${JSON.stringify((r.unjudged || []).map((x) => x.lens))} error=${r.error}`);
const is = (xs, ...want) => Array.isArray(xs) && [...xs].sort().join() === [...want].sort().join();

(async () => {
  const clean = await go();
  kase("P0", "control: three drafts, three judges, synthesis; risk-first wins, `failed` and `unjudged` are empty",
    clean.labels.length === 7 && clean.winningLens === "risk-first" && clean.plan.summary === "merged" && is(clean.failed) && is(clean.unjudged), show({ clean }));

  // ---- the judge ----
  const jd = await both("judge:risk-first");
  kase("P1", "a judge dead: the run ends with a plan from the judged drafts; the unjudged draft is not ranked as off-task but comes back in `unjudged`; `failed` names the judge",
    Object.values(jd).every((r) => !r.threw && r.winningLens === "mvp-first" && !r.ranked.some((x) => x.lens === "risk-first")
      && r.unjudged.length === 1 && r.unjudged[0].lens === "risk-first" && r.unjudged[0].plan.summary === "plan of risk-first" && is(r.failed, "judge:risk-first")), show(jd));
  const alljudges = await go(Object.fromEntries(LENSES.map((l) => [`judge:${l}`, "null"])));
  kase("P2", "all judges dead: the error does not call the drafts off-task, and all three come back in `unjudged`",
    !alljudges.threw && typeof alljudges.error === "string" && !/off-task/i.test(alljudges.error) && is((alljudges.unjudged || []).map((x) => x.lens), ...LENSES), show({ alljudges }));

  // ---- the synthesis ----
  const syn = await both("synthesize");
  kase("P3", "synthesis dead: the ranking comes back, `plan` is null, `draft` is the unmerged winner, `failed` names it",
    Object.values(syn).every((r) => !r.threw && r.winningLens === "risk-first" && r.ranked.length === 3 && r.plan === null && r.draft?.summary === "plan of risk-first" && is(r.failed, "synthesize")), show(syn));

  // ---- a drafter ----
  const dr = await both("draft:risk-first");
  kase("P4", "a drafter dead: the other drafts compete, `failed` names it",
    Object.values(dr).every((r) => !r.threw && r.winningLens === "mvp-first" && is(r.failed, "draft:risk-first")), show(dr));

  const nodraft = await go(Object.fromEntries(LENSES.map((l) => [`draft:${l}`, "null"])));
  kase("P6", "all drafters dead: the error says that no draft exists, not that the drafts were off-task or the task too narrow",
    !nodraft.threw && nodraft.labels.length === 3 && /no draft/i.test(nodraft.error) && !/off-task|narrow/i.test(nodraft.error) && nodraft.failed.length === 3, show({ nodraft }));

  const prose = DOC.split("```javascript")[0];
  kase("P5", "plan.md says what to do with `failed`, `unjudged` and `draft`", ["`failed`", "`unjudged`", "`draft`"].every((w) => prose.includes(w)), []);

  console.log(`${total} cases, ${red} red`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); process.exit(2); });
