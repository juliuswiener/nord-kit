---
name: review --scope repo --deep
description: "Full architectural audit: 12+ parallel specialists (architecture/quality/tests/deps/security/perf/observability/CI/APIs/data/docs/resilience) + adversarial verify, severity-ranked. Use for pre-release, handover, due-diligence, 'is this safe to build on'. Heavier than scrutinizing-projects."

---

# Multi-Agent Codebase Audit

## Overview

An architect-level audit that fans across **13 core specialist lanes in parallel**, **adversarially verifies high and critical findings** (by default one batched verifier per lane; with `verifyIntensity: 'thorough'`, 3 skeptics per finding, majority refute → drop), then **synthesizes a severity-ranked report**. Read-only by default. Cleaning is a separate follow-up after human review of findings — auto-fix in an unfamiliar codebase is unsafe.

The audit surfaces *what will hurt*, not *what could be prettier*. Findings have category, severity, file/line, impact, recommendation, and effort. Linter-grade nits are out of scope — formatters and CI already catch those.

## When to use vs alternatives

| Need | Use |
|---|---|
| Quick single-pass critique, one critique file | `review --scope repo` |
| Review a single PR or diff | `review --scope diff` |
| Verify a specific fix works | `verify` |
| Find a bug or trace a failure | `diagnose` |
| Security-only deep dive | `nord-core:reviewer` directly |
| **Pre-release / pre-handover / due-diligence / quarterly health** | **this skill** |

## Running it

Needs the Workflow tool in your tool list. If it is not there, do not retry: say in your report that
this mode could not run and why (in orch only the instructor and the qualifier hold Workflow).

You MUST invoke the bundled Workflow script with **absolute paths** and **args as a JSON object** (not a string):

```
Workflow({
  scriptPath: '<plugin-root>/skills/review/references/repo-deep/audit.workflow.js',
  args: { path: '/absolute/path/to/repo', skills: '<plugin-root>/skills', archetype: 'auto' }
})
```

**Common failure modes — avoid these:**
- ❌ `scriptPath: '~/.claude/...'` — tilde may not expand. Use full absolute path.
- ❌ `args: '{"path": "..."}'` — args must be a JSON object, not a string.
- ❌ Omitting `args` — the script has no cwd access and cannot infer the target or its own folder. `args.path` and `args.skills` are required.

**Args:**
- `path` (REQUIRED) — absolute path to the repo root.
- `skills` (REQUIRED) — absolute path of the `skills` folder of nord-core, the same root as in `scriptPath`. Three lanes read their reference from it.
- `archetype` — `auto` | `library` | `service` | `frontend` | `monorepo` | `cli` | `ml` | `embedded`. Determines which conditional lanes activate. `auto` lets Phase 1 infer it.
- `extraLanes` — array of conditional lane keys to force-enable (e.g. `['a11y', 'i18n', 'compliance']`). An unknown key, or a value that is not an array, stops the run before the first phase: no agent has run, and the error lists the valid keys.
- `severityFloor` — `low` | `medium` | `high` (default `low`). Drops findings below this severity from the synthesis.
- `maxFindingsPerLane` — default 20. Caps lane output for tractable synthesis.
- `verifyIntensity` — `off` | `lite` | `standard` (default) | `thorough`. Phase 3 verification used to spawn 3 independent skeptics *per* high-severity finding (e.g. 11 highs → 33 agents). The tiers:
  - `standard` (default) — one **batched** verifier per lane reviews all that lane's high+critical findings in a single call (reads cited files once). One verifier drops a finding only on an explicit refutation; there is no majority vote.
  - `lite` — batch-verify **criticals only**; high findings pass straight to synthesis (human reviews them anyway). Cheapest pass that still guards the showstoppers.
  - `off` — trust the lanes, no verification. Only for a fast first look.
  - `thorough` — the original 3-skeptics-per-finding, majority-refute-drops behaviour. Reserve for acquisition / high-stakes / multi-contributor audits where a false positive is genuinely costly.
- `lanes` — array of core lane keys to run *instead of* all core lanes (e.g. `['security', 'deps', 'tests']`) for a cheap targeted pass. Conditional/`extraLanes` still apply on top. An unknown key, or a value that is not an array, stops the run before the first phase: no agent has run, and the error lists the valid keys.
- `cheapGather` (EXPERIMENTAL, default OFF) — route the **lane specialists** (Phase 2 gather) to the
  bridge class `worker` (needs CC launched through the bridge — see `../../WORKERS.md`) while
  **Phase 3 adversarial verification + Phase 5 synthesis stay on the frontier**. This is a no-runtime-gate
  judgment skill, so the confident-wrong floor applies (`../../implement/references/gate-pattern.md`); keep
  OFF until a side-by-side run shows no quality regression vs the baseline. NOTE: wiring point is the
  lane-agent `model:` in `repo-deep/audit.workflow.js` — not yet enabled there; the inline
  the `review --deep` and `research` skills already expose `cheapGather`.

If the user only says "audit this repo," first determine the absolute repo root via `git rev-parse --show-toplevel` (fall back to `pwd` if not a git repo), then pass it as `args.path`.

The script honors `budget` if the user set a token target with `+Nk`.

### Right-sizing the run (cost vs value)

The full default fan-out is calibrated for **due-diligence / acquisition / multi-contributor** repos. For a smaller or lower-stakes target, dial it down — the heavy run's marginal findings (low-sev doc nits, near-duplicate drift entries) rarely justify the tokens:

| Target | Recommended args |
|---|---|
| Personal / hobby / single-user, <100k LOC | `severityFloor: 'medium'`, `verifyIntensity: 'lite'` |
| Standard team service, pre-release | defaults (`verifyIntensity: 'standard'`) |
| Acquisition / compliance / high-stakes | `verifyIntensity: 'thorough'` |
| Targeted question ("is the security/deps story ok?") | `lanes: ['security','deps','config']`, `verifyIntensity: 'lite'` |

If the repo is small, single-author, and low-stakes, prefer `review --scope repo` (single-pass) outright — see *When NOT to use this skill*.

### Operational note — don't fire-and-forget on an interruptible session

This is a long workflow (tens of minutes). If the launching session is suspended/closed mid-run the background workflow can orphan with no completion notification. It IS resumable: re-invoke with `resumeFromRunId: '<runId from the launch result>'` and completed agents return from cache. For unattended/cron use prefer a tighter config (above) so the wall-clock is short.

## The 5-phase topology

```
Phase 1: VITAL SIGNS + INTENT EXTRACTION (1 agent, blocking)
  ├─ Repo demographics, churn, branch protection, infer archetype
  ├─ Read README, ARCHITECTURE.md, ADRs/RFCs/design docs, CONTRIBUTING.md, CHANGELOG
  └─ Produce `vitals` + `intent` — flows into every lane's context. Findings get evaluated
     against stated intent (not generic best practice), drastically reducing false positives

Phase 2: PARALLEL LANES (13 agents + N conditional, all concurrent)
  ├─ Each lane gets the vital-signs context + its scope
  ├─ Returns structured findings list (capped)
  └─ Output streams into Phase 3 per-lane as it completes (pipeline, not barrier)

Phase 3: ADVERSARIAL VERIFICATION (high + critical findings, `lite`: critical only; standard: one batched verifier per lane; `thorough`: 3 agents per finding; concurrent)
  ├─ Each verifier prompted to REFUTE the finding
  ├─ standard/lite: one explicit isReal=false drops the finding, a missing verdict keeps it; `thorough`: ≥2/3 refute → finding dropped
  ├─ Reduces false positives from pattern-matching lanes
  └─ Every verifier runs as `nord-core:reviewer` with a generic refute prompt; the Security lane's verifier is no different

Phase 4: BLAST RADIUS (1 agent, concurrent with Phase 2)
  └─ 90-day churn heatmap, hotspot overlap with low-coverage modules

Phase 5: SYNTHESIS (1 agent, blocking after 2+3+4)
  ├─ Dedupe findings across lanes (security and deps both flag the same CVE)
  ├─ Cluster by file/module (which files have findings from 4+ lanes?)
  ├─ Severity calibration & effort estimate
  └─ Final report: "Top fix this quarter" rollup + full appendix
```

## The 13 core lanes

| # | Lane | Specialist agent | Primary scope |
|---|------|------------------|---------------|
| 1 | Architecture & Module Boundaries | `reviewer` | Coupling, cycles, layering violations, stated-vs-actual structure |
| 2 | Code Quality & Smells | `reviewer` + `review --scope diff` | Complexity hotspots, duplication, dead code, god classes, TODO age |
| 3 | Test Health | `reviewer` | Coverage by tier, flakiness, isolation, mock drift, untested critical paths |
| 4 | Dependencies & Supply Chain | (general) | Versions, CVEs, licenses, abandoned packages, lockfile drift |
| 5 | Security | `reviewer` + `review --lens security` | Secrets (current + git history), OWASP Top 10:2025 full coverage, crypto, authn/authz centralization, dependency audit (npm/pip/cargo/govulncheck); findings prioritized by severity × exploitability × blast-radius |
| 6 | Performance & Scalability | (general) | Algorithmic hotspots, N+1, sync I/O, index coverage, bundle size |
| 7 | Observability & Operations | (general) | Logging coverage, metrics, tracing, health checks, idempotency |
| 8 | Build, CI/CD & Release | (general) | Pipeline correctness, reproducibility, deploy, rollback, FF hygiene |
| 9 | API & Contract Design | (general) | Versioning, consistency, OpenAPI coverage, error response shape |
| 10 | Data & Schema | (general) | Migration safety, constraints, PII, retention, event versioning |
| 11 | Documentation & Onboarding | `researcher` | README, ADRs, runbooks, comment quality, tribal-knowledge files |
| 12 | Configuration, Secrets & Resilience | (general) | Config validation, secret mgmt, timeouts, circuit breakers, degradation |
| 13 | **Stated vs Actual Drift** | `reviewer` | **Claims in docs vs reality in code** — architecture drift, quality-bar drift, API/schema drift, stalled migrations, doc rot, compliance-claim drift |

Plus meta-lanes M1 (Vital Signs + Intent Extraction), M2 (Blast Radius), M3 (Synthesis), M4 (Adversarial Verification — one batched call per lane, per finding with `thorough`; runs inside the lane pipeline, not as a separate phase).

### Lane 5 Security — Extended Scope

Beyond the basic OWASP pattern scan, the security lane runs a full mandate: read-only guard, git-history + current-code secrets scan, structural injection patterns (`ast-grep`), dependency audit, OWASP Top 10:2025 checklist, granular sub-checks, `severity × exploitability × blast-radius` prioritization, remediation timelines, and a per-lane final checklist. **Full spec: `repo-deep/security-lane.md`**; the lane reads it first, read it too before tuning Lane 5.

The structural search needs a shell and the command `ast-grep`. If one is missing, use Grep and say so in your report.

**Intent flows everywhere.** Phase 1 produces a structured `intent` object (purpose, non-goals, stated architecture, stated quality bar, known debt, constraints, in-flight migrations) extracted from README/ARCHITECTURE/ADRs/CONTRIBUTING/design docs. Every lane evaluates findings against this — a "best practice violation" the docs accept is not a finding; a "violation of what the docs claim" is. Lane 13 explicitly hunts for the latter.

## Conditional add-on lanes

Activated by archetype detection or `extraLanes` arg:

| Key | Lane | Trigger |
|---|---|---|
| `a11y` | Frontend Accessibility | `frontend` archetype |
| `bundle` | Bundle & Render Perf | `frontend` archetype |
| `i18n` | Internationalization | Detected `i18n`/`locale` directories |
| `compliance` | Regulatory Touchpoints | Explicit opt-in (GDPR/HIPAA/PCI/SOC2 context) |
| `ml` | ML Pipeline Health | `ml` archetype |
| `embedded` | Memory & Real-time | `embedded` archetype |

## Project-archetype adaptations

`auto` mode infers archetype from manifest files & layout:

- `package.json` + framework (React/Vue/Next) → `frontend`
- `package.json` no framework + `bin/` → `cli`
- `pyproject.toml` + Dockerfile + service entry → `service`
- Multiple manifests in subdirs → `monorepo`
- `setup.py` + no service entry → `library`
- `notebooks/` + `pyproject.toml` with `torch`/`tensorflow` → `ml`

Each archetype tunes which lanes are mandatory vs deprioritized. A library has different test-pyramid expectations than a service; a frontend can skip Lane 10 (Data); a monorepo runs each lane per package.

## Output

The workflow returns structured data. **You (the invoking agent) then write three files** under `<repo>/.audit/<YYYY-MM-DD>/` and run the post-audit decision flow.

| File | Audience | Contents |
|---|---|---|
| `findings.json` | LLM / tooling | All findings + triage + parallelization + vitals + blast, machine-readable |
| `report.md` | Engineers reading async | Full report: verdict, executive summary, every finding with evidence, hotspot map, methodology, security remediation timelines |
| `summary.md` | Decision-maker, 30-second scan | `report.summary_markdown` verbatim — verdict, Top 3, bucket counts, no-brainer list, quick-win groups, needs-decision options |

**Security remediation timelines** — the synthesis agent MUST include this table in `report.md` whenever the security lane returns findings:

| Timeline | Applies to |
|---|---|
| **Immediate** | Exposed secrets (rotate before anything else) |
| **24 h** | CRITICAL vulnerabilities (RCE, unauthenticated data breach, credential theft) |
| **1 week** | HIGH vulnerabilities (exploitable under specific conditions, serious impact) |
| **1 month** | MEDIUM vulnerabilities (limited impact or hard to exploit) |
| **Backlog** | LOW / best-practice violations (schedule when convenient) |

## Post-audit triage

The synthesis agent classifies every finding into exactly one bucket:

| Bucket | Criterion |
|---|---|
| **NO BRAINER** | Trivially correct, <1h each, no design decision, no regression risk. Pin lockfile; bump known-safe CVE patch; add missing timeout; delete unused export. "Would you do it in 30 seconds without asking?" |
| **QUICK WIN** | Clear fix, <1 day each, low coordination, real value. "Add test for X", "centralize Y", "validate Z at boundary." |
| **NEEDS DECISION** | Requires user judgment between viable options. 2-4 options surfaced with pros/cons/effort + a recommendation only when one is clearly superior. |
| **MAJOR CHANGE** | >1 week or coordinated migration. Plan it, don't just do it. |
| **DEFER / ACCEPT** | Real finding, not worth fixing now. Justified per-item. |
| **INVESTIGATE** | Insufficient info — needs deeper analysis or data before acting. |

Every finding lives in exactly one bucket. The user is shown the breakdown before any work is done.

## Parallelization analysis

The synthesis groups Quick Wins and Major Changes into work-clusters and labels:

- **Concurrent groups** — independent file scopes, no logical dependency; safe to fan out across agents/contributors
- **Blocking dependencies** — e.g. "upgrade lib X first, then use new API"
- **Critical path** — longest blocking chain, determines minimum wall-clock for the cleanup
- **Coordination caveats** — shared-file conflicts, migration windows, deploy ordering

This lets the user compress remediation by dispatching parallel agents (`implement --from goal --parallel` or `implement --from goal --parallel`) against independent groups.

## After the workflow returns: required steps

When the workflow completes, you (the invoking agent) **MUST** do the following in order:

### 1. Write outputs to disk

```bash
DATE=$(date -I)  # YYYY-MM-DD
mkdir -p "<repo>/.audit/$DATE"
```

- If `failed` is not empty, say so first: `blast-radius` (the hotspot data is missing) or `synthesis` (`report` is null: write `findings.json` only, and say that there is no verdict or summary).
- `findings.json` ← `JSON.stringify({ vitals, blast, findings, report, laneSummaries, coverage, failed }, null, 2)` — `coverage.rows` has one row per lane (13 core + 6 conditional), each in `covered`, `partial`, `not_run` or `no_result`; `coverage.complete` is false when a core lane left no result or was not asked, or when `coverage.errors` is not empty; `coverage.rows[].unverified` lists the ids of findings that got no verdict: the batch verifier returned none for them, or with `thorough` none of their three skeptics answered (they stay in `findings`, unverified; the lane stays `covered`)
- `report.md` ← assemble from `report.{verdict, verdict_rationale, executive_summary, top_risks, clusters, quarter_plan, methodology_notes}` + a markdown table of every finding (id, severity, lane, file:lines, title)
- `summary.md` ← `report.summary_markdown` verbatim

### 2. Show the summary to the user

Display the contents of `summary.md` in chat. This is the only thing the user needs to read end-to-end.

### 3. Present next-step options

Needs `AskUserQuestion` in your tool list. In orch no role holds it: do not retry. Put the options and your recommended one in the report (or `send` them to @main) and stop there; the fixes wait for the human.

Use `AskUserQuestion` with these options (multi-select where applicable):

| Option | What happens |
|---|---|
| **Apply NO BRAINER fixes** (recommended) | Create branch `audit/<date>-no-brainers`. Apply each no-brainer fix one at a time using the right tool (Edit for code, Bash for tooling like lockfile pin or `npm pkg fix`). After each, run any cheap local check. **Show the diff and stop for user review before committing.** Never push without explicit approval. |
| **Walk through NEEDS DECISION items** (recommended) | Interactive loop: for each item, present options via `AskUserQuestion`, capture choice, append it to `findings.json` as `triage.needs_decision[i].user_decision`. Resolved items then route into a QUICK WIN sprint or a MAJOR CHANGE plan based on the chosen option's effort. |
| **Plan a QUICK WIN sprint** | Invoke `plan` with `report.parallelization.groups` as input — produces a fan-out-ready plan honoring blocking dependencies and the critical path. |
| **Plan a MAJOR CHANGE** | Pick one or more items from `report.triage.major_change`; invoke `plan` per change, seeding the plan with `suggested_approach` and `estimated_effort`. |
| **Save and exit** | No further action — user will triage manually from the report. |

These are NOT mutually exclusive. The default recommended sequence is: **apply no-brainers → walk through decisions → plan quick-win sprint** in one pass.

### 4. Safety rules during cleanup

- **One branch per bucket.** Don't intermix no-brainers with major changes.
- **Stop for review at every commit boundary**, not just at the end.
- **Run cheap local verification** after each fix (linter, type check, the tests touching the changed file).
- **No force-push, no `--no-verify`, no `--amend` on shared history.**
- **If a "no brainer" turns out to need judgment** (linter cascade reveals deeper issue), reclassify it and stop. Move it to NEEDS DECISION and surface for the user.

## Adapting lane prompts

Lane prompts live inside `repo-deep/audit.workflow.js` as top-level constants (`LANE_ARCHITECTURE`, `LANE_SECURITY`, etc.). To customize for your project:

1. Edit the constants directly — they're plain template strings
2. Re-invoke Workflow with the modified `scriptPath`
3. Resume with `resumeFromRunId` if you only edited one lane — the others return cached results instantly

## Finding confidence + provenance (anchored)

The finding/verdict schema lives in `repo-deep/audit.workflow.js` (not this file) — the script sets no confidence on a
finding, so these are the rules for the labels you state in the report, anchored:
- **Confidence (B)** ties to the evidence tier a finding survived: **high** = `toolVerified` with the command
  in `toolEvidence` (the lane reports a tool run — CVE, compiler/lint error; the workflow has no shell and
  does not rerun it, and a flag without `toolEvidence` goes to the verifier) OR survived the 3-skeptic majority
  refute (`thorough`; a finding none of its three skeptics answered is not counted as having survived it: its lane row in `coverage.rows[].unverified` names it, and it is not `high` on that ground); **medium** = lane-reported, static-only, or passed on unverified because it sits below the verify threshold (or the tier is `off`); **low** → route
  to the INVESTIGATE bucket, not asserted.
- **Provenance (A):** `toolVerified:true` findings are `explicit` (the lane names a tool run as source);
  reasoned/pattern-matched findings are `derived`. The drift lane (Stated-vs-Actual) is where `conflicts` live.
- **C — coverage_gap ≠ refuted:** a lane that couldn't run its tool (absent linter, no `--full` data) must
  surface as **coverage_gap / "unverified (tool absent)"** in `skipped`, kept distinct from a finding that
  was refuted-and-dropped by the verifier. Absence of a finding because the check didn't run is NOT a pass.

## Honest limitations

- **Sampling, not exhaustive.** Each lane has a finding cap (default 20) and reads excerpts, not entire trees. Large repos get represented, not surveyed.
- **The coverage table checks form only.** It shows which lane ended in which state and that every `skipped` entry is non-blank. It cannot show what a lane really read or whether a `skipped` text is a true reason. `summary.md` opens with it, written by the script, not by the synthesis model. A finding the batch verifier returned no verdict for (null, `verdicts: []`, no entry for its id, or an entry whose `isReal` is neither true nor false) stays in the report, unverified, and the table names it; the lane stays `covered`. With `thorough` the same holds for a finding that none of its three skeptics answered; a skeptic that returns null, or a verdict whose `isReal` is neither true nor false, casts no vote, and only two explicit refutations drop the finding.
- **No runtime verification.** Findings are static-analysis-grade. The audit can flag "no health check endpoint" but won't probe a running service.
- **Adversarial verification is necessary but not sufficient.** Skeptics can miss subtle real findings just as the original lane can produce false positives.
- **Untested for codebases >500k LOC.** Token budget and synthesis quality degrade.
- **Polyglot monorepos are harder.** Lane prompts default to language-agnostic prose; specific tool invocations (linters, audit tools) are best-effort per language.
- **The skill itself has not been adversarially baseline-tested per `author-skills` discipline.** Pattern-matching from prior architectural reviews; expect tuning iterations.

## Re-auditing

After major remediation, re-run the workflow. Track findings closed quarter-over-quarter as a tech-debt health metric. The triage buckets give you a stable taxonomy across runs — a quarter where NEEDS DECISION shrinks but MAJOR CHANGE doesn't is a quarter spent on decisions without acting.

## When NOT to use this skill

- **Single-PR review** — use `review --scope diff`, or the `reviewer` agent directly
- **Quick critique with one output file** — use `review --scope repo`
- **Debugging a specific bug** — use `diagnose`
- **You want a security scan only** — invoke `nord-core:reviewer` directly, skip the orchestration
- **Codebase under ~5k LOC** — overhead exceeds value; a single careful pass is faster
- **No git history available** — Phase 1 (Vital Signs) and Phase 4 (Blast Radius) become near-useless; consider skipping or using a lighter critique
- **The user wants automated cleanup** — this skill is read-only; remediation is a separate workflow with human-in-the-loop triage

## Instead of this

- `review --scope repo` — the same question, one pass instead of thirteen lanes
- `review --scope diff` — a single change rather than a whole tree
- `implement --from goal --parallel` — once you have findings and want them fixed
- `nord-core:reviewer`, `nord-core:researcher`, `nord-core:expert` — the underlying role agents this skill orchestrates
