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

  // ---- K*: a card behind the board cut stays on the board (ticket "skills-von-nord-core-verlieren-ergebnisse-still-...", audit r-kit-skills Nr. 8) ----
  // The curator's answer replaces the board, but it only saw the board's first characters.
  const card = (n) => ({ title: `card-${n}`, summary: `${n} `.padEnd(400, "s") });
  const first = Array.from({ length: 40 }, (_, n) => card(n));
  const seenByCurator = [];
  const curate = async (prompt, opts) => {
    const l = opts.label;
    if (l === "frame") return { brief: "b", directions: [], seed_questions: [] };
    if (l.startsWith("discuss-")) return { new_ideas: [], builds: [], research_requests: [] };
    if (l === "weave-r1") return { board: first, questions: [] };
    if (l.startsWith("weave-")) {
      // an honest curator: returns what it was shown whole (it fuses card-0 away), plus one new card
      const whole = [...first, { title: "new-weave-r2", summary: "s" }].filter((c) => prompt.includes(JSON.stringify(c)));
      seenByCurator.push(whole.length);
      return { board: [...whole.filter((c) => c.title !== "card-0"), { title: `new-${l}`, summary: "s" }], questions: [] };
    }
    return { themes: [], most_promising: [], plan_brief: "BRIEF" };
  };
  const kept = await runScript(SRC, { topic: "T", rounds: 3, thinkers: 2, research: false }, curate);
  const titles = kept.out.board.map((c) => c.title);
  const lost = first.slice(1).filter((c) => !titles.includes(c.title)).map((c) => c.title);
  kase("K0", "control: the curator was shown only a part of the 40 cards", seenByCurator.length === 2 && seenByCurator.every((n) => n > 1 && n < 30), [`shown whole per round: ${seenByCurator}`]);
  kase("K1", "every card the curator did not see whole is still on the final board, unchanged and once",
    lost.length === 0 && new Set(titles).size === titles.length && JSON.stringify(kept.out.board.find((c) => c.title === "card-39")) === JSON.stringify(card(39)),
    [`lost ${lost.length}: ${lost.slice(0, 6).join(" ")} ; duplicates: ${titles.length - new Set(titles).size}`]);
  kase("K2", "control: a card the curator saw whole and left out stays out (it was fused), the curator's new cards are there",
    !titles.includes("card-0") && titles.includes("new-weave-r2") && titles.includes("new-weave-r3"), [`titles: ${titles.slice(0, 5).join(" ")} …`]);

  // ---- F*: a null or thrown agent ends no run, what was gathered comes back, and `failed` names what died (Nr. 9) ----
  // `dead` maps a label prefix to "null" or "throws"; 3 rounds, 2 thinkers, 1 research question.
  async function withDead(dead) {
    const labels = [];
    const agent = async (prompt, opts) => {
      const l = opts.label;
      labels.push(l);
      const hit = Object.keys(dead).find((p) => l.startsWith(p));
      if (hit) { if (dead[hit] === "throws") throw new Error("agent died"); return dead[hit] === "blank" ? { board: [], questions: [] } : null; }
      const r = (/-r(\d)/.exec(l) || [])[1];
      if (l === "frame") return { brief: "b", directions: [], seed_questions: ["q?"] };
      if (l.startsWith("discuss-")) return { new_ideas: [{ title: `idea-${l}`, summary: "s" }], builds: [{ on: `base-${l}`, extension: "more" }], research_requests: ["rr"] };
      if (l.startsWith("weave-")) return { board: [{ title: `board-r${r}`, summary: "s" }], questions: ["q?"] };
      if (l.startsWith("research-")) return { question: "q?", summary: `finding-r${r}` };
      return { themes: [{ name: "t", idea_titles: [], insight: "i" }], most_promising: [], plan_brief: "BRIEF" };
    };
    try { return { ...(await runScript(SRC, { topic: "T", rounds: 3, thinkers: 2, researchers: 1 }, agent)).out, labels, threw: null }; }
    catch (e) { return { labels, threw: String(e && e.message || e) }; }
  }
  const both = async (label) => ({ null: await withDead({ [label]: "null" }), throws: await withDead({ [label]: "throws" }) });
  const fshow = (o) => Object.entries(o).map(([k, r]) => `${k}: threw=${r.threw} failed=${JSON.stringify(r.failed) || "(missing)"} board=${JSON.stringify((r.board || []).map((b) => b.title))} research=${JSON.stringify((r.research || []).map((f) => f.summary))}`);
  const names = (r, ...want) => !r.threw && Array.isArray(r.failed) && want.every((w) => r.failed.some((f) => f.startsWith(w)));
  const boardHas = (r, ...want) => want.every((w) => (r.board || []).some((b) => b.title === w));

  const syn = await both("synthesize");
  kase("F1", "synthesis dead: board and research come back, themes and plan_brief are empty, failed names synthesize",
    Object.values(syn).every((r) => names(r, "synthesize") && boardHas(r, "board-r3") && r.research.length === 2 && r.themes.length === 0 && r.plan_brief === ""), fshow(syn));
  const weave = await both("weave-r2");
  const weaveLast = await both("weave-r3");
  kase("F2", "a curator dead: the run goes on, and that round's new ideas and builds stay on the board uncurated next to the earlier board; failed names it",
    Object.values(weave).every((r) => names(r, "weave-r2") && r.plan_brief === "BRIEF") && Object.values(weaveLast).every((r) => names(r, "weave-r3")
      && boardHas(r, "board-r2", "idea-discuss-r3:first-principles", "idea-discuss-r3:cross-pollinator")
      && r.board.some((b) => b.title.includes("base-discuss-r3:first-principles") && b.summary === "more")),
    [...fshow(weave), ...fshow(weaveLast)]);
  const th = await both("discuss-r2:first-principles");
  kase("F3", "a thinker dead: failed names it, the run goes on", Object.values(th).every((r) => names(r, "discuss-r2:first-principles") && r.plan_brief === "BRIEF"), fshow(th));
  const res = await both("research-r2");
  kase("F4", "all research of a round dead: failed names it, and the findings of the round before are still in the result",
    Object.values(res).every((r) => names(r, "research-r2:q1") && r.research.length === 1 && r.research[0].summary === "finding-r1"), fshow(res));
  const fr = await both("frame");
  kase("F5", "frame dead: the run returns instead of throwing, starts no further agent, failed names frame",
    Object.values(fr).every((r) => names(r, "frame") && r.labels.length === 1), fshow(fr));
  const clean = await withDead({});
  kase("F6", "control: a clean run has an empty `failed` and only curated cards", Array.isArray(clean.failed) && clean.failed.length === 0 && clean.board.length === 1, fshow({ clean }));
  // a curator that answers with an empty board: the ideas of the round and the board before it must not go with it
  const blank = await withDead({ "weave-r2": "blank" }), blankLast = await withDead({ "weave-r3": "blank" });
  kase("F8", "a curator that returns an empty board counts as one that gave no answer: the board and the round's ideas stay, failed names it",
    names(blank, "weave-r2") && blank.plan_brief === "BRIEF" && names(blankLast, "weave-r3") && boardHas(blankLast, "board-r2", "idea-discuss-r3:first-principles", "idea-discuss-r3:cross-pollinator"), fshow({ blank, blankLast }));
  kase("F7", "ideas.md: the 'After the workflow returns' steps name `failed`", /`failed`/.test(after), []);

  // ---- A*: the research of every round stays, in the result and in the synthesis ----
  // 3 rounds = 2 research rounds, 1 question each; `len` pads each finding.
  async function researched(len) {
    let synth = "";
    const agent = async (prompt, opts) => {
      const l = opts.label;
      if (l === "frame") return { brief: "b", directions: [], seed_questions: ["q?"] };
      if (l.startsWith("discuss-")) return { new_ideas: [], builds: [], research_requests: [] };
      if (l.startsWith("weave-")) return { board: [], questions: ["q?"] };
      if (l.startsWith("research-")) return { question: "q?", summary: `finding-${l.slice(9, 11)} `.padEnd(len, ".") };
      synth = prompt;
      return { themes: [] };
    };
    const r = await runScript(SRC, { topic: "T", rounds: 3, thinkers: 2, researchers: 1 }, agent);
    return { ...r.out, synth };
  }
  const two = await researched(20);
  const rounds = (xs) => (xs || []).map((f) => f.summary.slice(0, 10)).join();
  kase("A1", "the result holds the findings of every research round, oldest first", rounds(two.research) === "finding-r1,finding-r2", [`research=${rounds(two.research)}`]);
  kase("A2", "the synthesis reads the findings of every research round", two.synth.includes("finding-r1") && two.synth.includes("finding-r2"),
    [`r1: ${two.synth.includes("finding-r1")} r2: ${two.synth.includes("finding-r2")}`]);
  const long = await researched(9000);
  const cut = (long.coverage.cuts || []).find((c) => c.block === "research → synthesis");
  kase("A3", "research too long for the synthesis: the cut falls on the older round, not on the newest, and `coverage` reports it against all rounds",
    long.synth.includes("finding-r2") && Boolean(cut) && cut.of > 18000 && long.coverage.complete === false,
    [`newest round reaches the synthesis: ${long.synth.includes("finding-r2")} ; cut=${JSON.stringify(cut)}`]);

  console.log(`${total} cases, ${red} red`);
  process.exit(red ? 1 : 0);
})().catch((e) => { console.log(`FAIL harness: ${e && e.stack || e}`); process.exit(2); });
