#!/usr/bin/env node
// brainstorm-abdeckung.test.cjs — does `plan --stage shortlist` say what it cut and what failed?
// Run: node brainstorm-abdeckung.test.cjs   (from plugins/nord-core/hooks, or by path)
//
// Ticket "skills-von-nord-core-verlieren-ergebnisse-still-...", audit r-kit-skills Nr. 2, 3, 9.
// Same pattern as lab-abdeckung.test.cjs: the real script under workflow-harness.cjs with a stub agent().
// C*: input cuts. The test does not know the caps; it measures what reached each prompt (the oracle).
//
// ponytail: parallel()/pipeline() in workflow-harness.cjs are our reading of the Workflow reference, not the runtime.

const fs = require("fs");
const path = require("path");
const { runScript } = require("./workflow-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const SRC = fs.readFileSync(path.join(ROOT, "skills/plan/references/shortlist/brainstorm.workflow.js"), "utf8");
const DOC = fs.readFileSync(path.join(ROOT, "skills/plan/references/shortlist.md"), "utf8");
const AFTER = (DOC.split(/^## After the workflow returns\s*$/m)[1] || "").split(/^## /m)[0];

const BIG = 1_000_000;
const SMALL = 40;
const PROBE = 24;
const PERSONA = "first-principles"; // the first persona: the only one that has ideas unless a case says otherwise

// One run. `answer(label, opts)` may return {value} to replace the stub's answer (or throw: a dead agent).
async function go({ len = SMALL, answer = () => undefined, args = {} } = {}) {
  const pad = (tag) => tag + ".".repeat(len);
  const frame = { restated_problem: pad("FRAME "), success_criteria: [], constraints: [], non_goals: [] };
  const prompts = [];
  const labels = [];
  const agent = async (prompt, opts) => {
    const l = opts.label;
    prompts.push(prompt);
    labels.push(l);
    const own = answer(l, opts);
    if (own) return own.value;
    if (l === "frame") return frame;
    if (l.startsWith("ideate:")) return { ideas: l === `ideate:${PERSONA}` ? [{ title: "Alpha", pitch: pad("PITCH "), mechanism: "m" }] : [] };
    if (l.startsWith("attack:")) return { kill: false, reason: "fine", severity: "low" };
    if (l.startsWith("defend:")) return { strengthened_pitch: pad("STRONG "), rebuttal: "r", first_test: "t" };
    if (l === "synthesize") return { shortlist: [{ title: "Alpha" }], recommendation: "REC" };
    throw new Error(`unexpected agent label ${l}`);
  };
  let r;
  let threw = null;
  try { r = await runScript(SRC, { topic: "T", personas: 2, critics: 3, ...args }, agent); }
  catch (e) { threw = String(e && e.message || e); r = { out: {}, logs: [] }; }
  return { ...r, threw, frame, prompts, labels };
}

let red = 0;
let total = 0;
function kase(id, name, ok, detail = []) {
  total++;
  console.log(`${ok ? "ok  " : "FAIL"} ${id} ${name}`);
  if (!ok) { red++; for (const d of detail) console.log(`       ${d}`); }
}
const keys = (xs) => [...new Set(xs)].sort();

// how much of each block did each prompt really get?
function observe(run) {
  const data = { frame: JSON.stringify(run.frame), survivors: JSON.stringify(run.out.survivors) };
  const seen = [];
  for (const p of run.prompts) {
    for (const [block, d] of Object.entries(data)) {
      const i = p.indexOf(d.slice(0, PROBE));
      if (i < 0) continue;
      let k = PROBE;
      while (k < d.length && p[i + k] === d[k]) k++;
      seen.push({ block, kept: k, of: d.length });
    }
  }
  return { seen, cut: seen.filter((s) => s.kept < s.of) };
}

(async () => {
  // ---- C*: cuts (Nr. 2) ----
  const small = await go();
  const big = await go({ len: BIG });
  const so = observe(small);
  const bo = observe(big);
  kase("C0", "control: the script runs (frame, 2 ideators, 3 critics, champion, synthesis); short inputs reach the prompts whole, long ones are cut in both blocks",
    small.prompts.length === 8 && small.out.recommendation === "REC" && keys(so.seen.map((s) => s.block)).join() === "frame,survivors" && so.cut.length === 0
      && keys(bo.cut.map((s) => s.block)).join() === "frame,survivors",
    [`prompts=${small.prompts.length} threw=${small.threw} cut blocks: ${keys(bo.cut.map((s) => s.block))}`]);
  const sc = small.out.coverage;
  kase("C1", "short inputs: coverage.complete=true with no cuts",
    Boolean(sc) && sc.complete === true && Array.isArray(sc.cuts) && sc.cuts.length === 0, [`coverage=${JSON.stringify(sc) || "(missing)"}`]);
  const bc = big.out.coverage;
  const entries = bc && Array.isArray(bc.cuts) ? bc.cuts : [];
  const observed = keys(bo.cut.map((s) => `${s.kept}/${s.of}`));
  const reported = keys(entries.map((c) => `${c.kept}/${c.of}`));
  kase("C2", "long inputs: coverage.complete=false and the entries are exactly the cuts the prompts show, each with its block",
    Boolean(bc) && bc.complete === false && entries.every((c) => typeof c.block === "string" && c.block) && observed.length > 0 && observed.join() === reported.join(),
    [`prompts show: ${observed.join(" ")}`, `coverage lists: ${reported.join(" ") || "(none)"}`]);
  const num = (n) => new RegExp(`(^|\\D)${n}(\\D|$)`);
  const unlogged = observed.filter((o) => { const [k, f] = o.split("/"); return !big.logs.some((l) => num(k).test(l) && num(f).test(l)); });
  kase("C3", "long inputs: every cut has a log() line with kept and of", observed.length > 0 && unlogged.length === 0, [`no log line for: ${unlogged.join(" ")}`]);
  const allKilled = await go({ len: BIG, answer: (l) => l.startsWith("attack:") ? { value: { kill: true, reason: "no", severity: "high" } } : undefined });
  kase("C4", "every idea killed: the early result still lists the cuts",
    Boolean(allKilled.out.coverage) && allKilled.out.coverage.complete === false && allKilled.out.coverage.cuts.length > 0, [`coverage=${JSON.stringify(allKilled.out.coverage) || "(missing)"}`]);
  kase("C5", "shortlist.md: the 'After the workflow returns' steps name `coverage`", /`coverage/.test(AFTER), [`section found: ${AFTER.length > 0}`]);

  // ---- V*: a critic that gave no verdict is no vote (Nr. 3). 3 critics, kill threshold 2. ----
  const dead = () => { throw new Error("agent died"); };
  const K = { kill: true, reason: "no", severity: "high" };
  const P = { kill: false, reason: "fine", severity: "low" };
  // vote(a, b, c): the answers of the feasibility, desirability and risk critics for the one idea; a function = a dead agent.
  const vote = (a, b, c) => go({ answer: (l) => {
    const v = { "attack:feasibility": a, "attack:desirability": b, "attack:risk": c };
    return l in v ? { get value() { return typeof v[l] === "function" ? v[l]() : v[l]; } } : undefined;
  } });
  const where = (r) => ({
    survived: (r.out.survivors || []).map((x) => x.title).join(),
    dropped: (r.out.dropped || []).map((x) => x.title).join(),
    unchecked: (r.out.unchecked || []).map((x) => x.title).join(),
    champion: r.labels.some((l) => l.startsWith("defend:")),
  });
  const show = (o) => Object.entries(o).map(([k, r]) => `${k}: ${JSON.stringify(where(r))}${r.threw ? ` threw ${r.threw}` : ""}`);
  const open = {
    "all null": await vote(null, null, null), "all dead": await vote(dead, dead, dead), "all {}": await vote({}, {}, {}),
    "kill, keep, null": await vote(K, P, null), "keep, null, dead": await vote(P, null, dead),
  };
  kase("V1", "too many votes missing to decide (the missing ones could still kill): the idea is in `unchecked`, not survived, not dropped, and gets no champion",
    Object.values(open).every((r) => { const w = where(r); return !r.threw && w.unchecked === "Alpha" && w.survived === "" && w.dropped === "" && !w.champion; }), show(open));
  kase("V2", "only unchecked ideas: the note does not say that every idea was killed",
    typeof open["all null"].out.note === "string" && !/every idea was killed/i.test(open["all null"].out.note), [`note: ${open["all null"].out.note}`]);
  const decided = { "kill, kill, null": await vote(K, K, null), "keep, keep, null": await vote(P, P, null) };
  const kk = where(decided["kill, kill, null"]), pp = where(decided["keep, keep, null"]);
  kase("V3", "control: missing votes that cannot change the outcome leave it decided (2 kills + 1 missing = dropped, 2 keeps + 1 missing = survived)",
    kk.dropped === "Alpha" && kk.unchecked === "" && kk.survived === "" && pp.survived === "Alpha" && pp.unchecked === "" && pp.champion, show(decided));
  const champ = decided["keep, keep, null"].prompts[decided["keep, keep, null"].labels.findIndex((l) => l.startsWith("defend:"))] || "";
  kase("V4", "a missing critic is no objection: the champion reads no 'undefined'", champ !== "" && !champ.includes("undefined"), [`champion prompt: ${champ.slice(champ.indexOf("Surviving objections"), champ.indexOf("Surviving objections") + 120)}`]);
  kase("V5", "shortlist.md: the 'After the workflow returns' steps name `unchecked`", /`unchecked`/.test(AFTER), []);
  // a kill threshold above the number of critics: the arithmetic alone would pass an idea nobody looked at
  const unseen = await go({ args: { killThreshold: 4 }, answer: (l) => l.startsWith("attack:") ? { value: null } : undefined });
  kase("V6", "no critic gave a verdict: the idea is unchecked even when the missing votes could not reach the kill threshold",
    where(unseen).unchecked === "Alpha" && where(unseen).survived === "" && !where(unseen).champion, show({ "killThreshold 4, all null": unseen }));

  // ---- F*: a null or thrown agent ends no run, what was gathered comes back, and `failed` names what died (Nr. 9) ----
  const kill1 = (label, how) => go({ answer: (l) => l === label ? { get value() { if (how === "throws") dead(); return null; } } : undefined });
  const failed = (r) => (Array.isArray(r.out.failed) ? r.out.failed.join(" | ") : "(missing)");
  const fshow = (o) => Object.entries(o).map(([k, r]) => `${k}: threw=${r.threw} failed=${failed(r)} survivors=${JSON.stringify((r.out.survivors || []).map((x) => x.title))}`);
  const both = async (label) => ({ null: await kill1(label, "null"), throws: await kill1(label, "throws") });
  const has = (r, re) => !r.threw && Array.isArray(r.out.failed) && r.out.failed.length === 1 && re.test(r.out.failed[0]);

  const syn = await both("synthesize");
  kase("F1", "synthesis dead: frame and survivors come back, shortlist is empty, failed names synthesize",
    Object.values(syn).every((r) => has(r, /^synthesize$/) && r.out.frame && r.out.survivors.length === 1 && Array.isArray(r.out.shortlist) && r.out.shortlist.length === 0), fshow(syn));
  const ide = await both("ideate:contrarian");
  kase("F2", "an ideator dead: the other ideas go on, failed names it", Object.values(ide).every((r) => has(r, /ideate:contrarian/) && r.out.survivors.length === 1), fshow(ide));
  const def = await both("defend:Alpha");
  kase("F3", "a champion dead: the survivor stays (with its own pitch), failed names it",
    Object.values(def).every((r) => has(r, /defend:Alpha/) && r.out.survivors.length === 1 && String(r.out.survivors[0].pitch).startsWith("PITCH")), fshow(def));
  const crit = await both("attack:risk");
  kase("F4", "a critic dead: failed names the lens and the idea", Object.values(crit).every((r) => has(r, /attack:risk.*Alpha/)), fshow(crit));
  const fr = await both("frame");
  kase("F5", "frame dead: the run returns instead of throwing, starts no further agent, failed names frame",
    Object.values(fr).every((r) => has(r, /^frame$/) && r.labels.length === 1), fshow(fr));
  kase("F6", "control: a clean run has an empty `failed`", Array.isArray(small.out.failed) && small.out.failed.length === 0, [`failed=${failed(small)}`]);
  const none = await go({ answer: (l) => l === "attack:risk" ? { value: null } : l.startsWith("attack:") ? { value: K } : undefined });
  kase("F7", "no idea survives and a critic was dead: the early result carries `failed` too", /attack:risk/.test(failed(none)), [`failed=${failed(none)}`]);
  kase("F8", "shortlist.md: the 'After the workflow returns' steps name `failed`", /`failed`/.test(AFTER), []);

  // ---- G*: no idea at all is not "every idea was killed": nothing was judged ----
  const mute = { null: await go({ answer: (l) => l.startsWith("ideate:") ? { value: null } : undefined }), "empty lists": await go({ answer: (l) => l.startsWith("ideate:") ? { value: { ideas: [] } } : undefined }) };
  kase("G1", "no ideator gave an idea: the note says that nothing was judged and how many gave no answer, not that ideas were killed; no critic starts",
    Object.values(mute).every((r) => !r.threw && /no idea/i.test(r.out.note) && !/killed|killThreshold/i.test(r.out.note) && !r.labels.some((l) => l.startsWith("attack:")) && r.out.survivors.length === 0 && r.out.coverage)
      && /2 of 2/.test(mute.null.out.note) && mute.null.out.failed.length === 2 && mute["empty lists"].out.failed.length === 0,
    Object.entries(mute).map(([k, r]) => `${k}: threw=${r.threw} note=${JSON.stringify(r.out.note)} failed=${failed(r)}`));
  const end = AFTER.slice(AFTER.indexOf("If `survivors`"));
  kase("G2", "shortlist.md: 'the red team killed everything' is tied to a kill log that has entries, and an empty one has its own sentence", /`dropped` is not, the red team killed everything/.test(end) && /`dropped` is empty too/.test(end), [end.slice(0, 400)]);

  console.log(`${total} cases, ${red} red`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); process.exit(2); });
