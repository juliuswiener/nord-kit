#!/usr/bin/env node
// work-package.test.cjs — plain-node checks for the implementer work package.
// Run: node work-package.test.cjs [section]   sections: ungueltig commitstand
//      abweichung historie budget zeit nachkontrolle unversioniert   (no argument = all)
//
// Runs on the real orch_tui history and a real graph of it, because the point is what a
// graph actually yields, not what a hand-made fixture would. The graph stands still
// (work-package.bench.cjs: the one of 2026-09-25, code checked out at its commit): the live
// one moved under this test and turned it red
// (nachkontrolle on 2026-09-25, subsysteme on 2026-11-09 through .review-tmp/).
// This does not test the package on today's graph.
// Vault: backlog/nord/implementierer-paket-aus-dem-graphen.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const WP = path.join(__dirname, "work-package.cjs");
// AK1 replay: 94cab77 "fix(agent): hand the write's place on" changed Agent, Deliver, Interrupt.
const HIST_COMMIT = "94cab77";
const bench = require("./work-package.bench.cjs");
const { REPO } = bench.missing ? {} : bench("wp-test-", { tree: true, commits: [HIST_COMMIT] });
const FIXTURE = path.join(__dirname, "work-package.fixture.json");

const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", maxBuffer: 1 << 28 });
const wp = require(WP);

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  -> " + detail}`);
}
const items = (pkg) => [...pkg.tiers.aendern, ...pkg.tiers.wahrscheinlich, ...pkg.tiers.pruefen];
const bare = (s) => String(s).replace(/^\./, "").replace(/\(\)$/, "");

const SECTIONS = {
  ungueltig() {
    const pkg = wp.buildPackage({ repo: REPO, questions: {
      symbols: ["Deliver", "GibtEsNichtImGraphen", "Interrupt"], terms: ["zzqqxxnichtda"], subsystems: ["agent"] } });
    const names = items(pkg).map((i) => bare(i.symbol));
    check("ungueltig: unknown symbol yields no entry", !names.includes("GibtEsNichtImGraphen"));
    check("ungueltig: empty term yields no entry", !names.some((n) => n.includes("zzqq")));
    check("ungueltig: valid symbols land in aendern",
      ["Deliver", "Interrupt"].every((s) => pkg.tiers.aendern.some((i) => bare(i.symbol) === s)),
      JSON.stringify(pkg.tiers.aendern.map((i) => i.symbol)));
    // Deliver and Interrupt are methods of Agent, and a method's receiver type joins aendern.
    check("ungueltig: aendern holds the valid symbols and their receiver, nothing else",
      JSON.stringify(pkg.tiers.aendern.map((i) => bare(i.symbol)).sort()) === '["Agent","Deliver","Interrupt"]',
      JSON.stringify(pkg.tiers.aendern.map((i) => i.symbol)));
    const none = wp.buildPackage({ repo: REPO, questions: { symbols: ["GibtEsNicht"], terms: [], subsystems: [] } });
    check("ungueltig: all-invalid questions give an empty package", items(none).length === 0);
  },

  // Findings of the first real worker run (vault: Übergabe 2026-09-24, Befunde 2–4).
  aufloesung() {
    const where = (pkg, s) => pkg.tiers.aendern.filter((i) => bare(i.symbol) === s).map((i) => i.file);
    const bySub = wp.buildPackage({ repo: REPO, questions: { symbols: ["Overview"], terms: [], subsystems: ["router"] } });
    check("aufloesung: an ambiguous name prefers the expected subsystem",
      JSON.stringify(where(bySub, "Overview")) === '["internal/router/overview.go"]', JSON.stringify(where(bySub, "Overview")));
    check("aufloesung: ...and then raises no feedback", bySub.feedback.length === 0, JSON.stringify(bySub.feedback));
    const qual = wp.buildPackage({ repo: REPO, questions: { symbols: ["Router.Overview"], terms: [], subsystems: [] } });
    check("aufloesung: Type.Method resolves through the receiver",
      JSON.stringify(where(qual, "Overview")) === '["internal/router/overview.go"]', JSON.stringify(where(qual, "Overview")));
    const router = qual.tiers.aendern.find((i) => i.symbol === "Router");
    check("aufloesung: a receiver declared in another file still gets its code",
      Boolean(router && /(^|\n)(type )?Router struct/.test(router.code || "") && router.file !== "internal/router/overview.go"),
      JSON.stringify(router && { file: router.file, code: (router.code || "").slice(0, 40) }));
    check("aufloesung: an unknown Type.Method drops", items(wp.buildPackage({ repo: REPO,
      questions: { symbols: ["Nirgends.Overview"], terms: [], subsystems: [] } })).length === 0);
    const term = wp.buildPackage({ repo: REPO, questions: { symbols: [], terms: ["deadlock"], subsystems: [] } });
    check("aufloesung: a term never pulls a test into aendern",
      term.tiers.aendern.every((i) => !/_test\.go$/.test(i.file)), JSON.stringify(term.tiers.aendern.map((i) => i.file)));
    // Router.Overview is no neighbour of Deliver (checked), so only `affected` can put it there.
    const aff = wp.buildPackage({ repo: REPO, questions: { symbols: ["Deliver"], affected: ["Router.Overview"], terms: [], subsystems: ["agent", "router"] } });
    check("aufloesung: affected symbols land in wahrscheinlich, not aendern",
      aff.tiers.wahrscheinlich.some((i) => i.id === "router_router_overview")
        && !aff.tiers.aendern.some((i) => i.id === "router_router_overview"),
      JSON.stringify(aff.tiers.aendern.map((i) => i.symbol)));
    check("aufloesung: affected items carry a signature",
      aff.tiers.wahrscheinlich.filter((i) => i.id === "router_router_overview").every((i) => i.signature));
  },

  // Gaps the with/without comparison showed (pkg3 read New() and the comments over pipes.write).
  umgebung() {
    const pkg = wp.buildPackage({ repo: REPO, questions: { symbols: ["Deliver"], terms: [], subsystems: ["agent"] } });
    const ctor = pkg.tiers.wahrscheinlich.find((i) => i.id === "internal_agent_agent_new");
    check("umgebung: the receiver's constructor comes with full code",
      Boolean(ctor && ctor.code && ctor.code.includes("func New(cfg Config) *Agent")), JSON.stringify(ctor));
    // 57 references point at Agent, 30 of them from a signature; only New() is a
    // same-package, non-test, non-method one. None of the others may ride along with code.
    const withCode = pkg.tiers.wahrscheinlich.filter((i) => i.code).map((i) => i.symbol);
    check("umgebung: no other signature user of Agent gets code", JSON.stringify(withCode) === '["New()"]', JSON.stringify(withCode));
    // Spec (internal/abrun): ParseSpec names it in its signature; Block and Manifest
    // only hold it as a field, on a line of their own — they must not get code.
    const spec = wp.buildPackage({ repo: REPO, questions: { symbols: ["Spec"], terms: [], subsystems: ["abrun"] } });
    const specCode = spec.tiers.wahrscheinlich.filter((i) => i.code).map((i) => i.symbol).sort();
    check("umgebung: a field reference is no constructor (declaration-line rule)",
      JSON.stringify(specCode) === '["ParseSpec()"]', JSON.stringify(specCode));
    const deliver = pkg.tiers.aendern.find((i) => bare(i.symbol) === "Deliver");
    check("umgebung: the doc comment right above a declaration comes with it",
      Boolean(deliver && deliver.code.startsWith("// Deliver")), JSON.stringify((deliver && deliver.code || "").slice(0, 60)));
    const sha = git("rev-parse", "HEAD").trim();
    check("umgebung: code with its comment is still verbatim at the commit",
      git("show", `${sha}:${deliver.file}`).includes(deliver.code));
  },

  // Knobs for the second series: each must change the package, and the defaults must hold.
  tuning() {
    const q = { symbols: ["Deliver"], terms: ["write"], subsystems: ["agent"] };
    // Term hits are hints, not change targets: by default they land in wahrscheinlich.
    const termHits = (pkg) => pkg.tiers.wahrscheinlich.filter((i) => /write/i.test(i.symbol));
    const def = wp.buildPackage({ repo: REPO, questions: q });
    check("tuning: defaults are subsystem-only terms, 5 per term",
      wp.TUNING.maxPerTerm === 5 && wp.TUNING.termsInSubsystem === true);
    check("tuning: term hits stay inside the expected subsystem",
      termHits(def).length > 0 && termHits(def).every((i) => i.file.startsWith("internal/agent/")),
      JSON.stringify(termHits(def).map((i) => i.file)));
    check("tuning: at most maxPerTerm hits per term", termHits(def).length <= wp.TUNING.maxPerTerm, String(termHits(def).length));
    const wide = wp.buildPackage({ repo: REPO, questions: q, tuning: { termsInSubsystem: false, maxPerTerm: 5 } });
    check("tuning: termsInSubsystem=false reaches outside", termHits(wide).some((i) => !i.file.startsWith("internal/agent/")),
      JSON.stringify(termHits(wide).map((i) => i.file)));
    const full = wp.buildPackage({ repo: REPO, questions: q, budgetTokens: 1e9, tuning: { wahrFull: true } });
    check("tuning: wahrFull gives wahrscheinlich full code",
      full.tiers.wahrscheinlich.filter((i) => i.code).length > def.tiers.wahrscheinlich.filter((i) => i.code).length);
    const nop = wp.buildPackage({ repo: REPO, questions: q, tuning: { pruefen: false } });
    check("tuning: pruefen=false empties the tier", nop.tiers.pruefen.length === 0 && def.tiers.pruefen.length > 0);
    // The overlay is written by hand: two pairs for Deliver, one every threshold admits and one
    // only the loose ones (count 1, confidence 0.2). It is gone again before the next section.
    const dl = "agent_agent_deliver";
    const pair = (other, count, conf) => [`${dl}|${other}`, { count, support: 1, confidence: { [dl]: conf, [other]: conf }, lift: 1, last: 0 }];
    const ccPath = path.join(REPO, "graphify-out", "cochange.json");
    fs.writeFileSync(ccPath, JSON.stringify({ version: 1, opts: { minCount: 1 }, nodes: {}, links: [], packagePairs: {},
      pairs: Object.fromEntries([pair("router_router_overview", 5, 0.9), pair("router_router_removeworktree", 1, 0.2)]) }));
    const cc = (pkg) => pkg.tiers.pruefen.filter((i) => i.via === "cochange").length;
    const loose = wp.buildPackage({ repo: REPO, questions: q, budgetTokens: 1e9, tuning: { ccMinConfidence: 0.15, ccMinCount: 1 } });
    const strict = wp.buildPackage({ repo: REPO, questions: q, budgetTokens: 1e9 });
    fs.rmSync(ccPath);
    check("tuning: looser AP12 thresholds admit more neighbours", cc(loose) === 2 && cc(strict) === 1, `${cc(loose)} vs ${cc(strict)}`);
  },

  // Messreihe 2 misses: terms are phrases, code has identifiers. "idle nudge" must find
  // nudgeIdleWorkers (ab92a97 changed it), "worktree remove" removeWorktree (2a63b3e).
  begriffe() {
    const pkgOf = (terms, subsystems, tuning) => wp.buildPackage({ repo: REPO, questions: { symbols: [], terms, subsystems }, tuning });
    const find = (terms, subsystems) => pkgOf(terms, subsystems).tiers.wahrscheinlich.map((i) => bare(i.symbol));
    const a = find(["idle nudge"], ["app"]);
    check("begriffe: a phrase finds the identifier with its words in another order", a.includes("nudgeIdleWorkers"), JSON.stringify(a));
    const b = find(["worktree remove"], ["router"]);
    check("begriffe: verb and noun find removeWorktree", b.includes("removeWorktree"), JSON.stringify(b));
    const c = find(["idle nudge"], ["app"]);
    check("begriffe: the label matching more words ranks first", c[0] === "nudgeIdleWorkers", JSON.stringify(c));
    check("begriffe: a stop word alone finds nothing", find(["the and"], []).length === 0);
    check("begriffe: by default a term hit never enters aendern", pkgOf(["idle nudge"], ["app"]).tiers.aendern.length === 0);
    const split = pkgOf(["idle nudge"], ["app"], { termTier: "split" });
    check("begriffe: termTier split sends a hit carrying every word to aendern",
      split.tiers.aendern.some((i) => bare(i.symbol) === "nudgeIdleWorkers")
      && !split.tiers.aendern.some((i) => bare(i.symbol) === "nudgeMessage"), JSON.stringify(split.tiers.aendern.map((i) => i.symbol)));
  },

  // Expected subsystems are checked against the graph (234c539: the decomposition named
  // worker/task/probing, none of them a package, and the filter cut the real hits).
  subsysteme() {
    const hits = (subsystems) => {
      const p = wp.buildPackage({ repo: REPO, questions: { symbols: [], terms: ["decide policy"], subsystems } });
      return [...p.tiers.aendern, ...p.tiers.wahrscheinlich].map((i) => i.file);
    };
    check("subsysteme: names that match no package are dropped, then nothing filters",
      hits(["probing", "nosuchpackage"]).some((f) => f.startsWith("internal/permit/")), JSON.stringify(hits(["probing", "nosuchpackage"])));
    check("subsysteme: a real package still filters", !hits(["agent"]).some((f) => f.startsWith("internal/permit/")),
      JSON.stringify(hits(["agent"])));
    check("subsysteme: a mix keeps only the real one", !hits(["agent", "probing"]).some((f) => f.startsWith("internal/permit/")));
  },

  // The Read guard refuses a ranged read wholly inside these spans (Befund 1).
  bereiche() {
    const pkg = wp.buildPackage({ repo: REPO, questions: { symbols: ["Deliver"], terms: [], subsystems: ["agent"] } });
    const it = pkg.tiers.aendern.find((i) => bare(i.symbol) === "Deliver");
    const spans = (pkg.ranges || {})[it && it.file] || [];
    const lines = fs.readFileSync(path.join(REPO, it.file), "utf8").split("\n");
    check("bereiche: every aendern item with code has a span",
      pkg.tiers.aendern.filter((i) => i.code).every((i) => (pkg.ranges || {})[i.file]), JSON.stringify(pkg.ranges));
    check("bereiche: the Deliver span is exactly its code in the working tree",
      spans.some(([s, e]) => lines.slice(s - 1, e).join("\n") === it.code), JSON.stringify(spans));
  },

  commitstand() {
    const sha = git("rev-parse", `${HIST_COMMIT}~1`).trim();
    const pkg = wp.buildPackage({ repo: REPO, commit: `${HIST_COMMIT}~1`,
      questions: { symbols: ["Deliver", "Interrupt"], terms: [], subsystems: ["agent"] } });
    check("commitstand: package names the resolved commit", pkg.commit === sha, pkg.commit);
    const withCode = items(pkg).filter((i) => i.code || i.signature);
    check("commitstand: package carries code", withCode.length >= 2, String(withCode.length));
    const cache = {};
    for (const i of withCode) {
      cache[i.file] ??= git("show", `${sha}:${i.file}`);
      const text = i.code || i.signature;
      check(`commitstand: ${i.file} ${i.symbol} is verbatim at ${sha.slice(0, 7)}`, cache[i.file].includes(text));
    }
    // The graph is at HEAD; the snippet must still come from the named commit.
    const deliver = pkg.tiers.aendern.find((i) => bare(i.symbol) === "Deliver");
    check("commitstand: Deliver at the old commit still takes writeMu", deliver && deliver.code.includes("writeMu"));
    const head = wp.buildPackage({ repo: REPO, questions: { symbols: ["Deliver"], terms: [], subsystems: ["agent"] } });
    const d2 = head.tiers.aendern.find((i) => bare(i.symbol) === "Deliver");
    check("commitstand: Deliver at HEAD no longer does", d2 && !d2.code.includes("writeMu.Lock"));
  },

  abweichung() {
    const q = { symbols: ["Deliver"], terms: [], subsystems: [] };
    const wrong = wp.buildPackage({ repo: REPO, questions: { ...q, subsystems: ["tui"] } });
    check("abweichung: wrong subsystem reports to the orchestrator", wrong.feedback.length > 0);
    check("abweichung: the report names subsystem, coupling and weight",
      wrong.feedback.every((f) => f.subsystem && f.coupling && typeof f.weight === "number"),
      JSON.stringify(wrong.feedback));
    check("abweichung: the report names internal/agent",
      wrong.feedback.some((f) => f.subsystem.includes("internal/agent")), JSON.stringify(wrong.feedback));
    const right = wp.buildPackage({ repo: REPO, questions: { ...q, subsystems: ["agent"] } });
    check("abweichung: matching subsystem reports nothing", right.feedback.length === 0, JSON.stringify(right.feedback));
  },

  historie() {
    if (!fs.existsSync(FIXTURE)) {
      check("historie: fixture exists (record it: node work-package.cjs decompose --repo <orch_tui> \"<auftrag>\")", false);
      return;
    }
    const fx = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
    const pkg = wp.buildPackage({ repo: REPO, commit: `${HIST_COMMIT}~1`, questions: fx.questions });
    const got = new Set(pkg.tiers.aendern.map((i) => bare(i.symbol)));
    for (const s of fx.changed) check(`historie: aendern covers ${s}`, got.has(s), JSON.stringify([...got]));
    // The fixture's `changed` must itself be what the commit changed, or the check is hollow.
    check("historie: fixture.changed matches the diff", JSON.stringify(wp.changedSymbols(REPO, HIST_COMMIT).sort())
      === JSON.stringify([...fx.changed].sort()), JSON.stringify(wp.changedSymbols(REPO, HIST_COMMIT)));
  },

  budget() {
    // The cap sits halfway between aendern alone and the uncapped package, so a cut is
    // forced and must take pruefen first and leave aendern whole.
    const q = { symbols: ["Deliver", "Interrupt"], terms: [], subsystems: ["agent"] };
    const tok = (p) => wp.renderMarkdown(p).length / 4;
    const full = wp.buildPackage({ repo: REPO, budgetTokens: 1e9, questions: q });
    const floor = wp.buildPackage({ repo: REPO, budgetTokens: 0, questions: q });
    const cap = Math.round((tok(floor) + tok(full)) / 2);
    const pkg = wp.buildPackage({ repo: REPO, budgetTokens: cap, questions: q });
    const md = wp.renderMarkdown(pkg);
    check("budget: uncapped package is above the cap (else nothing is tested)", tok(full) > cap, `${tok(full)} vs ${cap}`);
    check("budget: rendered package stays under the cap", md.length / 4 <= cap, `${md.length / 4} vs ${cap}`);
    check("budget: pruefen is cut before wahrscheinlich",
      pkg.tiers.pruefen.length < full.tiers.pruefen.length && pkg.tiers.wahrscheinlich.length > 0);
    check("budget: aendern survives the cut", pkg.tiers.aendern.length >= 2 && pkg.tiers.aendern.every((i) => i.code));
    check("budget: header names commit and the do-not-reread note",
      md.includes(pkg.commit) && md.includes("nicht erneut lesen"));
  },

  zeit() {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "wp-zeit-"));
    const q = path.join(out, "q.json");
    fs.writeFileSync(q, JSON.stringify({ symbols: ["Deliver", "Overview"], terms: ["wedge"], subsystems: ["agent"] }));
    const t0 = Date.now();
    const r = spawnSync("node", [WP, "dispatch", "--repo", REPO, "--questions", q, "--out", out], { encoding: "utf8" });
    const secs = (Date.now() - t0) / 1000;
    check("zeit: dispatch exits 0", r.status === 0, r.stderr.slice(0, 300));
    check("zeit: dispatch under 10 s", secs < 10, `${secs}s`);
    fs.rmSync(out, { recursive: true, force: true });
  },

  nachkontrolle() {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "wp-check-"));
    const q = path.join(out, "q.json");
    fs.writeFileSync(q, JSON.stringify({ symbols: ["Deliver", "Interrupt"], terms: [], subsystems: ["agent"] }));
    const r = spawnSync("node", [WP, "dispatch", "--repo", REPO, "--commit", `${HIST_COMMIT}~1`,
      "--questions", q, "--out", out], { encoding: "utf8" });
    const run = r.stdout.trim().split("\n").pop();
    const dir = path.join(out, run);
    check("nachkontrolle: dispatch prints a run id with a package", fs.existsSync(path.join(dir, "package.json")), r.stdout + r.stderr);
    // A replayed worker: the real 94cab77 diff, plus reads in, outside and again inside the package.
    const patch = path.join(out, "diff.patch");
    fs.writeFileSync(patch, git("diff", `${HIST_COMMIT}~1`, HIST_COMMIT));
    const inside = "internal/agent/agent.go";
    // go.mod holds no code node, so no graph can put it into a package. router.go sat inside
    // the package on the graph of 2026-09-25 and made this check depend on the graph.
    const outside = "go.mod";
    fs.writeFileSync(path.join(dir, "reads.jsonl"), [
      { file: inside, verdict: "deny" }, { file: inside, verdict: "deny" },
      { file: outside, verdict: "allow" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const c = spawnSync("node", [WP, "check", "--repo", REPO, "--out", out, "--diff", patch, run], { encoding: "utf8" });
    check("nachkontrolle: check exits 0", c.status === 0, c.stderr.slice(0, 300));
    let m = {};
    try { m = JSON.parse(fs.readFileSync(path.join(dir, "metrics.json"), "utf8")); } catch {}
    for (const k of ["aendernOhneAenderung", "aenderungenAusserhalb", "leseZugriffeAusserhalb", "erneutGelesen"])
      check(`nachkontrolle: metrics has ${k}`, Array.isArray(m[k]), JSON.stringify(m).slice(0, 300));
    check("nachkontrolle: the test file of the diff is a change outside the package",
      (m.aenderungenAusserhalb || []).some((x) => String(x).includes("wedgedqueue_test.go")));
    check("nachkontrolle: go.mod is a read outside", (m.leseZugriffeAusserhalb || []).includes(outside));
    check("nachkontrolle: agent.go read twice counts as re-read", (m.erneutGelesen || []).includes(inside));
    check("nachkontrolle: Deliver and Interrupt were changed", !(m.aendernOhneAenderung || ["x"]).length,
      JSON.stringify(m.aendernOhneAenderung));
    fs.rmSync(out, { recursive: true, force: true });
  },

  // Graph data orch_tui does not have, so a throwaway repo carries it. taxgraph's graph
  // holds code nodes with source_file null (20, ELSTER Kennzahlen) and "" (284); a JS
  // class brings a neighbour named constructor. All three crashed or leaked into the
  // package on 2026-09-25 (vault: audits/claude-mem-als-stoss, Lauf 5 und 7).
  graphrand() {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wp-graphrand-"));
    const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    fs.mkdirSync(path.join(repo, "web"));
    fs.writeFileSync(path.join(repo, "web/store.js"),
      "class Store {\n  constructor() { this.q = []; }\n  pending() { return this.q.length; }\n}\n");
    g("init", "-q");
    g("add", "web/store.js");
    g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "store");
    const node = (id, label, file, line) => ({ id, label, file_type: "code", source_file: file, source_location: `L${line}` });
    const edge = (source, target, relation) => ({ source, target, relation, confidence: "EXTRACTED", source_location: "L3" });
    fs.mkdirSync(path.join(repo, "graphify-out"));
    fs.writeFileSync(path.join(repo, "graphify-out/graph.json"), JSON.stringify({
      built_at_commit: g("rev-parse", "HEAD").trim(),
      nodes: [node("pending", ".pending()", "web/store.js", 3), node("ctor", ".constructor()", "web/store.js", 2),
        node("kz_null", "E0800502 (Summe Gewerbe)", null, 1), node("kz_leer", "E0800503 (Summe Leer)", "", 1)],
      links: [edge("pending", "ctor", "calls"), edge("pending", "kz_null", "references"), edge("pending", "kz_leer", "references")],
    }));
    const build = (questions) => {
      try { return wp.buildPackage({ repo, questions, cochange: false }); } catch (e) { return { threw: e.message }; }
    };
    const noFileless = (pkg) => !pkg.threw && items(pkg).every((i) => typeof i.file === "string" && i.file);

    const p = build({ symbols: ["pending"] });
    check("graphrand: a neighbour named constructor does not crash", !p.threw, p.threw);
    const ctor = p.threw ? null : items(p).find((i) => bare(i.symbol) === "constructor");
    check("graphrand: constructor carries text, not Object's constructor",
      ctor && [ctor.code, ctor.signature].every((t) => t === undefined || typeof t === "string"), JSON.stringify(ctor));
    check("graphrand: neighbours without a file stay out", noFileless(p), JSON.stringify(p.threw || items(p).map((i) => i.file)));
    for (const q of [{ symbols: ["E0800502 (Summe Gewerbe)"] }, { terms: ["E08005"] }, { symbols: ["E0800503 (Summe Leer)"] }]) {
      const r = build(q);
      check(`graphrand: ${JSON.stringify(q)} does not crash and yields no file-less entry`, noFileless(r),
        JSON.stringify(r.threw || items(r).map((i) => i.file)));
    }
    fs.rmSync(repo, { recursive: true, force: true });
  },

  // A graph built over a working tree also holds folders git never saw. orch_tui's
  // .review-tmp/ (two mutation copies, 22 nodes) landed in aendern, wahrscheinlich and
  // pruefen and turned "subsysteme" red (vault: backlog/nord, 2026-11-09). A throwaway repo
  // carries the same shape; the untracked path sorts BEFORE the tracked one, so an
  // unfiltered symbol pick takes it. Known files = index + tree the graph was built at:
  // a file deleted since (taxgraph: 8232 of 13706 nodes) and one committed since the build
  // both stay, only what no commit and no index ever held goes.
  unversioniert() {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wp-unversioniert-"));
    const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    const commit = (msg) => g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src/store.js"),
      "function pending() { return helper() + 1; }\nfunction helper() { return lateral() + deep(); }\n" +
      "function lateral() { return 2; }\nfunction deep() { return 3; }\n");
    fs.writeFileSync(path.join(repo, "src/old.js"), "function oldFn() { return 4; }\n");
    g("init", "-q");
    g("add", "src");
    commit("store, old");
    const builtAt = g("rev-parse", "HEAD").trim();
    g("rm", "-q", "src/old.js");
    fs.writeFileSync(path.join(repo, "src/new.js"), "function newFn() { return 5; }\n");
    g("add", "src/new.js");
    commit("drop old, add new");
    fs.mkdirSync(path.join(repo, ".review-tmp")); // on disk, never added
    fs.writeFileSync(path.join(repo, ".review-tmp/store_mut.js"), "function pending() { return 0; }\n");

    const node = (id, label, file, line) => ({ id, label, file_type: "code", source_file: file, source_location: `L${line}` });
    const edge = (source, target, confidence) => ({ source, target, relation: "calls", confidence, source_location: "L2" });
    const GHOST = ".review-tmp/store_mut.js";
    const graphOf = (builtAtCommit) => ({
      built_at_commit: builtAtCommit,
      nodes: [node("pending", ".pending()", "src/store.js", 1), node("helper", ".helper()", "src/store.js", 2),
        node("lateral", ".lateral()", "src/store.js", 3), node("deep", ".deep()", "src/store.js", 4),
        node("old_fn", ".oldFn()", "src/old.js", 1), node("new_fn", ".newFn()", "src/new.js", 1),
        node("g_pending", ".pending()", GHOST, 1), node("g_wahr", ".ghostWahr()", GHOST, 2), node("g_pruef", ".ghostPruef()", GHOST, 3)],
      links: [edge("helper", "lateral", "EXTRACTED"), edge("helper", "old_fn", "EXTRACTED"), edge("helper", "new_fn", "EXTRACTED"),
        edge("helper", "g_wahr", "EXTRACTED"), edge("helper", "deep", "INFERRED"), edge("helper", "g_pruef", "INFERRED")],
    });
    fs.mkdirSync(path.join(repo, "graphify-out"));
    const build = (builtAtCommit, symbols) => {
      fs.writeFileSync(path.join(repo, "graphify-out/graph.json"), JSON.stringify(graphOf(builtAtCommit)));
      try { return wp.buildPackage({ repo, questions: { symbols }, cochange: false }); } catch (e) { return { threw: e.message }; }
    };
    const files = (tier) => tier.map((i) => `${i.file}:${bare(i.symbol)}`);
    const has = (tier, want) => tier.some((i) => i.file === want[0] && bare(i.symbol) === want[1]);
    const ghosts = (pkg) => files(items(pkg)).filter((f) => f.startsWith(".review-tmp/"));

    const pick = build(builtAt, ["pending"]);
    check("unversioniert: aendern takes the tracked pending, not the untracked twin",
      !pick.threw && has(pick.tiers.aendern, ["src/store.js", "pending"]) && !ghosts(pick).length,
      JSON.stringify(pick.threw || files(pick.tiers.aendern)));
    const nb = build(builtAt, ["helper"]);
    check("unversioniert: wahrscheinlich holds no untracked neighbour",
      !nb.threw && !nb.tiers.wahrscheinlich.some((i) => i.file.startsWith(".review-tmp/")), JSON.stringify(nb.threw || files(nb.tiers.wahrscheinlich)));
    check("unversioniert: pruefen holds no untracked neighbour",
      !nb.threw && !nb.tiers.pruefen.some((i) => i.file.startsWith(".review-tmp/")), JSON.stringify(nb.threw || files(nb.tiers.pruefen)));
    // positive controls: the filter must not eat what git knows
    check("unversioniert: tracked neighbours stay (wahrscheinlich lateral, pruefen deep)",
      !nb.threw && has(nb.tiers.wahrscheinlich, ["src/store.js", "lateral"]) && has(nb.tiers.pruefen, ["src/store.js", "deep"]),
      JSON.stringify(nb.threw || [files(nb.tiers.wahrscheinlich), files(nb.tiers.pruefen)]));
    check("unversioniert: a file deleted since the graph was built stays",
      !nb.threw && has(nb.tiers.wahrscheinlich, ["src/old.js", "oldFn"]), JSON.stringify(nb.threw || files(nb.tiers.wahrscheinlich)));
    check("unversioniert: a file committed since the graph was built stays",
      !nb.threw && has(nb.tiers.wahrscheinlich, ["src/new.js", "newFn"]), JSON.stringify(nb.threw || files(nb.tiers.wahrscheinlich)));
    // built_at_commit git does not know: no reference tree, so no filter and no crash
    const lost = build("0".repeat(40), ["pending"]);
    check("unversioniert: a built_at_commit git does not know leaves the graph unfiltered",
      !lost.threw && has(lost.tiers.aendern, [GHOST, "pending"]), JSON.stringify(lost.threw || files(lost.tiers.aendern)));
    fs.rmSync(repo, { recursive: true, force: true });
  },
  // decompose() calls `claude -p`. A stub on PATH stands in for it and answers like the real CLI did on
  // 2026-11-25 (claude 2.1.327, no ANTHROPIC_API_KEY, as in the orch daemon): --bare is "Not logged in" as a
  // JSON result with is_error on STDOUT, exit 1, stderr empty; without --bare the Abo login answers.
  // ponytail: the stub proves the argument list and the error path, not the model. That claude --safe-mode
  // really gives JSON is a measurement (vault: backlog/nord, the Messung of the ticket), not a unit test.
  decompose() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp-decompose-"));
    const log = path.join(dir, "argv.log");
    const out = path.join(dir, "out");
    fs.writeFileSync(path.join(dir, "claude"), [
      "#!/usr/bin/env node",
      "const argv = process.argv.slice(2), mode = process.env.STUB_MODE;",
      "require('fs').appendFileSync(process.env.STUB_LOG, JSON.stringify(argv) + '\\n');",
      "const say = (o, code) => { process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 1, usage: {}, ...o })); process.exit(code || 0); };",
      "const nologin = () => say({ is_error: true, result: 'Not logged in · Please run /login' }, 1);",
      "if (argv.includes('--bare') && !process.env.ANTHROPIC_API_KEY) nologin();",
      "if (mode === 'nologin') nologin();",
      "if (mode === 'question') say({ is_error: false, result: 'Welchen Auftrag meinst Du genau?' });",
      "if (mode === 'stderr') { process.stderr.write('boom from stderr'); say({ is_error: true, result: 'from stdout' }, 2); }",
      "if (mode === 'iserror0') say({ is_error: true, result: 'Credit balance is too low' });",
      "if (mode === 'garbage') { process.stdout.write('not json at all'); process.exit(0); }",
      "say({ is_error: false, structured_output: { symbols: ['Deliver'], affected: [], terms: ['wedge'], subsystems: ['agent'] } });",
    ].join("\n"), { mode: 0o755 });
    const run = (mode) => { // the way orch runs it: node work-package.cjs dispatch, PATH with the stub, no API key
      fs.rmSync(log, { force: true });
      const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH, STUB_MODE: mode, STUB_LOG: log };
      delete env.ANTHROPIC_API_KEY;
      const r = spawnSync("node", [WP, "dispatch", "--repo", REPO, "--out", out, "--no-activate", "Aendere Deliver"], { encoding: "utf8", env });
      let argv = [];
      try { argv = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n")[0]); } catch { /* claude never ran */ }
      return { r, argv, first: r.stderr.split("\n")[0] };
    };
    const detail = (x) => `exit ${x.r.status}, argv ${JSON.stringify(x.argv).slice(0, 120)}, stderr ${JSON.stringify(x.r.stderr.slice(0, 200))}`;

    const ok = run("ok");
    const runId = ok.r.stdout.trim().split("\n").pop();
    check("decompose: dispatch works without --bare and without ANTHROPIC_API_KEY (the Abo login)",
      ok.r.status === 0 && /^run-\d+$/.test(runId) && fs.existsSync(path.join(out, runId, "package.json")), detail(ok));
    const a = ok.argv, after = (flag) => a[a.indexOf(flag) + 1];
    check("decompose: claude gets --safe-mode, no tools, no session file, a JSON schema, JSON output, and no --bare",
      a.includes("--safe-mode") && !a.includes("--bare") && a.includes("--no-session-persistence") && a.includes("--tools") && after("--tools") === ""
        && a.includes("--json-schema") && after("--output-format") === "json", JSON.stringify(a).slice(0, 200));

    const nologin = run("nologin");
    check("decompose: a failed call names its reason on the first stderr line (it is on claude's stdout)",
      nologin.r.status === 1 && nologin.first === "Error: decompose failed: Not logged in · Please run /login", detail(nologin));
    check("decompose: ...and that is all of it: no stack trace, under 300 bytes",
      !/\n\s+at /.test(nologin.r.stderr) && nologin.r.stderr.length < 300, `${nologin.r.stderr.length} bytes`);
    const said = run("stderr");
    check("decompose: what claude wrote on stderr comes before its stdout",
      said.r.status === 1 && said.first === "Error: decompose failed: boom from stderr", detail(said));
    const iserr = run("iserror0");
    check("decompose: is_error with exit 0 is a failure too",
      iserr.r.status === 1 && iserr.first === "Error: decompose failed: Credit balance is too low", detail(iserr));
    const question = run("question");
    check("decompose: an answer without JSON is a clean error, not a SyntaxError",
      question.r.status === 1 && question.first === "Error: decompose failed: no JSON in the answer: Welchen Auftrag meinst Du genau?", detail(question));
    const garbage = run("garbage");
    check("decompose: output that is not JSON at all is a clean error too",
      garbage.r.status === 1 && garbage.first === "Error: decompose failed: not json at all", detail(garbage));
    const gone = spawnSync(process.execPath, [WP, "dispatch", "--repo", REPO, "--out", out, "--no-activate", "Aendere Deliver"],
      { encoding: "utf8", env: { ...process.env, PATH: path.join(dir, "none") } }); // no claude on PATH
    check("decompose: no claude installed is a clean error that names it",
      gone.status === 1 && gone.stderr.split("\n")[0] === "Error: decompose failed: spawnSync claude ENOENT", JSON.stringify(gone.stderr.slice(0, 200)));
    fs.rmSync(dir, { recursive: true, force: true });
  },
};

// Review b1-5 (2026-12-23): throwaway Go repos with hand-written graphs, because the cases
// (a same-named type in a subfolder, no ast-grep, a cut budget) do not occur in the history.
function klein(dir) { // dir = "" (repo root) or "internal/router"
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wp-klein-"));
  const at = (f) => path.posix.join(dir, f);
  const src = {
    "amock/router.go": "package amock\n\n// Router is a TEST DOUBLE.\ntype Router struct {\n\tcalls int\n}\n",
    "router.go": "package router\n\n// Router is the real one.\ntype Router struct {\n\tmu int\n}\n",
    "overview.go": "package router\n\nfunc (r *Router) Overview() string {\n\treturn helper(r)\n}\n",
    "helper.go": "package router\n\nfunc helper(r *Router) string {\n\treturn \"x\"\n}\n",
  };
  for (const [f, text] of Object.entries(src)) {
    fs.mkdirSync(path.dirname(path.join(repo, at(f))), { recursive: true });
    fs.writeFileSync(path.join(repo, at(f)), text);
  }
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  g("init", "-q");
  g("add", "-A", "--", ".");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "klein");
  const node = (id, label, f) => ({ id, label, file_type: "code", source_file: at(f), source_location: "L3" });
  fs.mkdirSync(path.join(repo, "graphify-out"));
  fs.writeFileSync(path.join(repo, "graphify-out/graph.json"), JSON.stringify({
    built_at_commit: g("rev-parse", "HEAD").trim(),
    nodes: [node("router", "Router", "overview.go"), node("overview", ".Overview()", "overview.go"), node("helper", "helper()", "helper.go")],
    links: [{ source: "router", target: "overview", relation: "method", confidence: "EXTRACTED" },
      { source: "overview", target: "helper", relation: "calls", confidence: "EXTRACTED" }],
  }));
  return repo;
}
const KLEIN_Q = { symbols: ["Router.Overview"], affected: [], terms: [], subsystems: [] };

SECTIONS.typordner = function () {
  for (const dir of ["internal/router", ""]) {
    const repo = klein(dir);
    const router = wp.buildPackage({ repo, questions: KLEIN_Q }).tiers.aendern.find((i) => i.symbol === "Router");
    check(`typordner: the type comes from its own folder, not from a subfolder (${dir || "repo root"})`,
      router?.file === path.posix.join(dir, "router.go") && router.code.includes("the real one"),
      JSON.stringify(router && { file: router.file, code: (router.code || "").slice(0, 60) }));
    fs.rmSync(repo, { recursive: true, force: true });
  }
};

// A PATH that holds git and nothing else: no ast-grep, wherever the machine installed it.
function nurGit() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wp-nurgit-"));
  fs.symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path.join(bin, "git"));
  return bin;
}
const dispatch = (repo, extra, env = {}) => {
  const q = path.join(repo, "graphify-out", "q.json");
  fs.writeFileSync(q, JSON.stringify(KLEIN_Q));
  const r = spawnSync(process.execPath, [WP, "dispatch", "--repo", repo, "--questions", q, ...extra],
    { encoding: "utf8", env: { ...process.env, ...env } });
  const out = path.join(repo, ".nord", "work-package");
  return { r, out, run: (r.stdout || "").trim().split("\n").pop() };
};

SECTIONS.ohneastgrep = function () {
  const repo = klein("internal/router"), bin = nurGit();
  const x = dispatch(repo, [], { PATH: bin });
  check("ohneastgrep: dispatch fails and names ast-grep instead of handing out a package without code",
    x.r.status === 1 && x.r.stderr.split("\n")[0] === "Error: ast-grep fehlt im PATH" && !fs.existsSync(x.out),
    `exit ${x.r.status}, stdout ${x.r.stdout.trim()}, stderr ${x.r.stderr.slice(0, 200)}`);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
};

// The Read guard refuses a full Read of every file in pkg.files, so only delivered content may put one there.
SECTIONS.waechter = function () {
  const repo = klein("internal/router");
  const guard = (file) => spawnSync(process.execPath, [path.join(__dirname, "..", "hooks", "package-read-guard.cjs")], {
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", cwd: repo, tool_input: { file_path: path.join(repo, file) } }),
  }).stdout;
  const full = dispatch(repo, []);
  check("waechter: a file whose code the package carries is refused (positive control)",
    guard("internal/router/helper.go").includes('"deny"'), full.r.stderr);
  const cut = dispatch(repo, ["--budget", "1"]);
  const pkg = JSON.parse(fs.readFileSync(path.join(cut.out, cut.run, "package.json"), "utf8"));
  check("waechter: the cut budget leaves helper() without code or signature (precondition)",
    pkg.tiers.wahrscheinlich.some((i) => i.symbol === "helper()" && !i.code && !i.signature), JSON.stringify(pkg.tiers.wahrscheinlich));
  check("waechter: a file of which the package carries nothing may be read", guard("internal/router/helper.go") === "",
    Object.keys(pkg.files).join(" "));
  check("waechter: the change target stays refused", guard("internal/router/overview.go").includes('"deny"'));
  fs.rmSync(repo, { recursive: true, force: true });
};

const only = process.argv[2];
for (const [name, fn] of Object.entries(SECTIONS)) {
  if (only && only !== name) continue;
  if (!REPO && /\bREPO\b/.test(fn)) { console.log(`NICHT GEPRUEFT: work-package ${name}: ${bench.missing}`); continue; }
  try { fn(); } catch (e) { check(`${name}: threw`, false, e.stack.split("\n").slice(0, 3).join(" | ")); }
}
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
