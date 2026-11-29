#!/usr/bin/env node
// lab-abdeckung.test.cjs — does `plan --stage ideas` say which input it cut?
// Run: node lab-abdeckung.test.cjs   (from plugins/nord-core/hooks, or by path)
//      LAB_SCRIPT=<copy of lab.workflow.js> node lab-abdeckung.test.cjs   (mutation runs: a COPY, never the real file)
//
// Ticket "die-ideenrunde-kuerzt-jede-eingabe-still-bei-7000-zeichen-und-der-lauf-meldet-es-nicht".
// lab.workflow.js hands every agent JSON blocks that j() cuts to a fixed length. This test does not know those
// lengths. It feeds blocks far longer than any cap, measures how much of each block reached each prompt (the
// oracle), and demands that the result's `coverage` and the log() lines say exactly that.
//
// ponytail: parallel() in workflow-harness.cjs is our reading of the Workflow reference, not the runtime.
// Upgrade path: one recorded live run as a fixture.

const fs = require("fs");
const path = require("path");
const { runScript } = require("./workflow-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT = process.env.LAB_SCRIPT || path.join(ROOT, "skills/plan/references/ideas/lab.workflow.js");
const DOC = process.env.LAB_DOC || path.join(ROOT, "skills/plan/references/ideas.md");
const SRC = fs.readFileSync(SCRIPT, "utf8");

const BIG = 1_000_000; // far above any cap: a block this long is cut wherever it goes
const SMALL = 40; //      far below every cap: nothing is cut
const PROBE = 24; //      first characters of a block that tell a prompt carries it

// One run of the script; `len` is the length of every long field the stub agents hand out.
async function go(len) {
  const pad = (tag) => tag + ".".repeat(len);
  const context = { background: pad("CONTEXT ") };
  const frame = { brief: pad("FRAME "), directions: ["d1", "d2", "d3"], seed_questions: [pad("SEEDQ ")] };
  const contrib = { new_ideas: [{ title: "NEW", summary: pad("CONTRIB ") }], builds: [], research_requests: ["rr"] };
  const board = [{ title: pad("BOARD-TITLE "), summary: "s" }];
  const questions = [pad("QUESTION ")];
  const finding = { question: "rq", summary: pad("RESEARCH ") };
  const note = pad("NOTE ");
  const prompts = [];
  const agent = async (prompt, opts) => {
    prompts.push(prompt);
    const l = opts.label;
    if (l === "frame") return frame;
    if (l.startsWith("discuss-")) return contrib;
    if (l.startsWith("weave-")) return { board, questions, round_note: note };
    if (l.startsWith("research-")) return finding;
    if (l === "synthesize") return { themes: [], most_promising: [], plan_brief: "BRIEF" };
    throw new Error(`unexpected agent label ${l}`);
  };
  const r = await runScript(SRC, { topic: "T", context, rounds: 2, thinkers: 2, researchers: 1 }, agent);
  // The blocks as the script serializes them (j() is JSON.stringify(x) cut to n): every prompt carries a prefix of one of these.
  const data = {
    context: JSON.stringify(context),
    frame: JSON.stringify(frame),
    "seed questions": JSON.stringify(frame.seed_questions),
    questions: JSON.stringify(questions),
    board: JSON.stringify(board),
    "board titles": JSON.stringify(board.map((b) => b.title)),
    contributions: JSON.stringify([contrib, contrib]),
    research: JSON.stringify([finding]),
    "round notes": JSON.stringify(["R1: " + note, "R2: " + note]),
  };
  // The oracle: how much of each block did each prompt really get?
  const seen = [];
  for (const p of prompts) {
    for (const [block, d] of Object.entries(data)) {
      const i = p.indexOf(d.slice(0, PROBE));
      if (i < 0) continue;
      let k = PROBE;
      while (k < d.length && p[i + k] === d[k]) k++;
      seen.push({ block, kept: k, of: d.length });
    }
  }
  const cut = seen.filter((s) => s.kept < s.of);
  return { ...r, prompts, data, seen, cut };
}

let red = 0;
let total = 0;
function kase(id, name, ok, detail = []) {
  total++;
  console.log(`${ok ? "ok  " : "FAIL"} ${id} ${name}`);
  if (!ok) { red++; for (const d of detail) console.log(`       ${d}`); }
}
const key = (kept, of) => `${kept}/${of}`;
const keys = (xs) => [...new Set(xs)].sort();
const blocks = (r) => keys(r.cut.map((s) => s.block));

(async () => {
  const small = await go(SMALL);
  const big = await go(BIG);

  // ---- S*: the harness reaches the real pipeline, and the oracle can see (a oracle that sees nothing passes every case) ----
  kase("S1", "the script runs under the harness: 9 agent calls (frame, 2 rounds of 2 thinkers + curator, 1 research, synthesis), a result with the fields the skill reads",
    small.prompts.length === 9 && small.out.plan_brief === "BRIEF" && Array.isArray(small.out.board),
    [`prompts=${small.prompts.length} plan_brief=${JSON.stringify(small.out.plan_brief)}`]);
  kase("S2", "control: with short inputs every block reaches some prompt whole",
    Object.keys(small.data).every((b) => small.seen.some((s) => s.block === b && s.kept === s.of)),
    [`not seen whole: ${Object.keys(small.data).filter((b) => !small.seen.some((s) => s.block === b && s.kept === s.of)).join(", ")}`]);
  kase("S3", "control: with inputs far above any cap every one of the 9 blocks is cut in some prompt (the oracle sees the cut)",
    blocks(big).length === Object.keys(big.data).length,
    [`cut blocks: ${blocks(big).join(", ")}`]);

  // ---- N*: no cut, no alarm ----
  const sc = small.out.coverage;
  kase("N1", "short inputs: the result says complete=true with no cuts",
    Boolean(sc) && sc.complete === true && Array.isArray(sc.cuts) && sc.cuts.length === 0,
    [`coverage=${sc ? JSON.stringify(sc) : "(the return value has no `coverage`)"}`]);

  // ---- R*: the result names every cut ----
  const bc = big.out.coverage;
  const entries = bc && Array.isArray(bc.cuts) ? bc.cuts : [];
  kase("R1", "long inputs: coverage.complete=false and every entry names its block with kept and of as numbers",
    Boolean(bc) && bc.complete === false && entries.length > 0 &&
    entries.every((c) => typeof c.block === "string" && c.block !== "" && Number.isInteger(c.kept) && Number.isInteger(c.of)),
    [`coverage=${bc ? JSON.stringify(bc).slice(0, 300) : "(the return value has no `coverage`)"}`]);
  const observed = keys(big.cut.map((s) => key(s.kept, s.of)));
  const reported = keys(entries.map((c) => key(c.kept, c.of)));
  kase("R2", "long inputs: the entries are exactly the cuts the prompts show (kept and of per cut, none missing, none invented)",
    observed.length > 0 && observed.join() === reported.join(),
    [`prompts show ${observed.length} cuts: ${observed.join(" ")}`, `coverage lists ${reported.length}: ${reported.join(" ") || "(none)"}`]);

  // ---- L*: the run says so while it runs ----
  const num = (n) => new RegExp(`(^|\\D)${n}(\\D|$)`);
  const unlogged = observed.filter((o) => { const [k, f] = o.split("/"); return !big.logs.some((l) => num(k).test(l) && num(f).test(l)); });
  kase("L1", "long inputs: every cut has a log() line that carries kept and of",
    observed.length > 0 && unlogged.length === 0,
    [`no log line for: ${unlogged.join(" ") || "(no cut seen)"}`, `log lines: ${big.logs.length}`]);

  // ---- D*: the caller is told to say it ----
  const doc = fs.readFileSync(DOC, "utf8");
  const after = (doc.split(/^## After the workflow returns\s*$/m)[1] || "").split(/^## /m)[0];
  kase("D1", "ideas.md: the 'After the workflow returns' steps name `coverage`",
    /coverage/.test(after), [`section found: ${after.length > 0}`]);

  console.log(`${total} cases, ${red} red`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); process.exit(2); });
