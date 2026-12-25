---
name: plan
description: "Parallel planning tournament: N lens-planners draft, judges score with an on/off-task gate, synth merges the winner with the best of the rest. Add --deep for the sequential Planner→Architect→Critic pass afterwards."
argument-hint: "[--stage ideas|shortlist|spec] [--deep] <task>"

---

# plan — parallel planning tournament

Invoking this skill IS opt-in to multi-agent orchestration. Run the Workflow tool with the
script below. Pass the task as `args.task` (fall back to the conversation).

Needs the Workflow tool in your tool list. If it is not there, do not retry: say in your report that
this mode could not run and why (in orch only the instructor and the qualifier hold Workflow).

**When NOT to use:** for a tightly-scoped refactor in a rich/active repo (dirty working tree,
many recently-touched files), the free multi-lens exploration tends to drift onto the most
salient local artifact instead of your task — prefer `plan --deep` (sequential, focused) or direct
authoring. plan shines on an OPEN solution space ("how should we approach X"), not on
"plan this precise change".

**When NOT to use — multi-item batch:** plan is SINGLE-OBJECTIVE. For a batch of ≥3
independent items ("fix all N points", a checklist, a list of distinct fixes) it SILENTLY DROPS
items: `taskRestatement` collapses N points into one sentence (planner keeps the salient subset),
the judge scores only `onTask`+quality with NO coverage axis (a plan covering 2 of 5 items still
reads on-task → passes), and single-winner + best-of-rest synthesis carries the winner's coverage
holes forward. A batch is a DECOMPOSITION job, not a tournament — route it to
`implement --from goal` (decompose to N stories, each its own deterministic gate). Use plan only when the N
points genuinely reduce to ONE objective with an open solution space.

Why over plan --deep: plan --deep runs ONE plan through sequential Planner→Architect→Critic debate.
plan explores the solution space in parallel, then synthesizes — better when the right
approach is not obvious.

The result is **pending approval** — hand off to `implement --from plan` for execution.

If `failed` is not empty, say so first: it names every agent that gave no answer. A draft in `unjudged` got no verdict; it was not rejected. `plan: null` means the synthesis gave no answer: present `draft`, the unmerged winner.

> Anti-drift design (planners anchor on salient repo state, not the task): every draft must
> restate the task + name out-of-scope items first; the judge hard-gates off-task drafts to 0
> BEFORE scoring quality; synthesis re-checks the winner matches the task. If your `args.task`
> mentions a file only as an illustration, tag it `[EXAMPLE, not the target]`.

```javascript
export const meta = {
  name: 'plan',
  description: 'Parallel multi-approach planning tournament (on/off-task gated)',
  phases: [
    { title: 'Draft', detail: 'parallel planners, different lenses' },
    { title: 'Judge', detail: 'on/off-task gate + quality score' },
    { title: 'Synthesize', detail: 'merge winner + best of rest' },
  ],
}
const task = (args && args.task) || 'the task described in the conversation'
const GUARD = `Plan ONLY the task above. IGNORE unrelated working-tree changes, recently-modified files, and prominent artifacts that are NOT named in the task. A file named only as an illustration is NOT the target. If your plan addresses anything other than the task heading, you are OFF-TASK and have failed.`
const LENSES = [
  { key:'mvp-first',          prompt:'Simplest path to working value. Minimize scope, ship fast, defer the rest.' },
  { key:'risk-first',         prompt:'Surface the highest risks/unknowns first and de-risk them early. Favor robustness.' },
  { key:'architecture-first', prompt:'Clean long-term design, the right abstractions and boundaries, maintainability.' },
]
const PLAN_SCHEMA = { type:'object', properties:{
  taskRestatement:{type:'string', description:'the task in ONE sentence, your own words'},
  outOfScope:{type:'array', items:{type:'string'}, description:'2-3 things explicitly NOT part of this task'},
  summary:{type:'string'}, steps:{type:'array', items:{type:'string'}},
  risks:{type:'array', items:{type:'string'}}, tradeoffs:{type:'string'},
  principles:{type:'array', items:{type:'string'}, description:'3-5 guiding principles (--deep mode)'},
  decisionDrivers:{type:'array', items:{type:'string'}, description:'top 3 decision drivers (--deep mode)'},
  viableOptions:{type:'array', items:{type:'object', properties:{name:{type:'string'},pros:{type:'array',items:{type:'string'}},cons:{type:'array',items:{type:'string'}}}}, description:'>=2 viable options with pros/cons (--deep mode)'},
  preMortem:{type:'array', items:{type:'string'}, description:'3 failure scenarios (--deep, widened pass)'},
  testPlan:{type:'object', properties:{unit:{type:'string'},integration:{type:'string'},e2e:{type:'string'},observability:{type:'string'}}, description:'unit/integration/e2e/observability (--deep, widened pass)'} },
  required:['taskRestatement','outOfScope','summary','steps'] }
const SCORE_SCHEMA = { type:'object', properties:{
  onTask:{type:'boolean', description:'true ONLY if the plan addresses the requested task, not some other repo concern'},
  onTaskReason:{type:'string'},
  score:{type:'number', description:'0-10 quality, ASSUMING on-task'},
  complexityFit:{type:'number', description:'0-10: is this the right AMOUNT of machinery for this problem? 10 = as simple as the task allows. 5 = carries structure nobody asked for. 0 = over- or under-engineered enough to be the wrong plan.'} },
  required:['onTask','onTaskReason','score','complexityFit'] }

// every agent goes through ask(): a dead one (null, or a throw) ends no run, it is named in the result's `failed`
const failed = []
const ask = async (prompt, opts) => {
  const r = await agent(prompt, opts).catch(() => null)
  if (!r) failed.push(opts.label)
  return r
}

const drafts = await parallel(LENSES.map(l => () =>
  ask(`TASK: ${task}\n\nFIRST: restate the task in one sentence (taskRestatement) and list 2-3 outOfScope items. THEN draft an implementation plan.\nLens: ${l.key} — ${l.prompt}\n${GUARD}\nGround steps in the actual codebase, but stay on the task.`,
        { label:`draft:${l.key}`, phase:'Draft', schema:PLAN_SCHEMA })
    .then(p => ({ lens:l.key, plan:p }))))
const valid = drafts.filter(Boolean).filter(d => d.plan)

if (!valid.length) return { error: 'no draft: none of the planners gave an answer, so nothing was judged; run again', unjudged: [], failed, ranked: [] }

const judged = await parallel(valid.map(d => () =>
  ask(`TASK (the ONLY thing that counts as on-task): ${task}\n\nStep 1 — BINARY GATE: does this plan address THE TASK above, or did it drift onto a different repo concern (a dirty-tree change, a recently-touched file, a salient artifact)? Set onTask=false if it addresses anything other than the task. An off-task plan is worthless no matter how good.\nStep 2 — only if on-task, score quality 0-10.\nStep 3 — score complexityFit 0-10: is this the right AMOUNT of machinery for THIS problem, or does it build for a scale, a generality or a failure mode nobody asked for? Ask what a version reaching 90% of the value at 10% of the complexity would look like, and score against THAT, not against an ideal system.\nPlan (${d.lens}): restatement="${d.plan.taskRestatement}" | ${JSON.stringify(d.plan)}`,
        { label:`judge:${d.lens}`, phase:'Judge', schema:SCORE_SCHEMA })
    .then(s => ({ ...d, onTask:!!(s&&s.onTask), score:(s&&s.score)||0, fit:(s&&s.complexityFit), eff:(s&&s.onTask)?((s&&s.score)||0):0, review:s }))))

// a draft without a judge's verdict is not off-task: it was not judged, and comes back as it is
const scored = judged.filter(d => typeof d.review?.onTask === 'boolean')
const unjudged = judged.filter(d => !scored.includes(d)).map(d => ({ lens:d.lens, plan:d.plan }))
scored.sort((a,b) => b.eff - a.eff)
const winner = scored[0]
if (!winner || winner.eff === 0) {
  const error = unjudged.length
    ? 'no judged draft can be used; the drafts without a verdict are in `unjudged`'
    : 'all drafts off-task or zero — task likely too narrow for plan; use plan --deep or author directly'
  return { error, unjudged, failed, ranked: scored.map(s => ({ lens:s.lens, onTask:s.onTask, score:s.score, reason:s.review&&s.review.onTaskReason })) }
}
const onTaskPlans = scored.filter(s => s.onTask)
const final = await ask(`Synthesize ONE final implementation plan for THIS TASK: ${task}\n\nGUARD: the final plan MUST address the task above. Before writing, confirm the winning plan matches the task heading — if it drifted, correct it to address the actual task, do NOT carry the drift forward.\nBase it on the winning "${winner.lens}" plan, grafting from the other ON-TASK approaches ONLY what earns its complexity.\nGrafting only ever ADDS, so it needs a brake: for each idea you carry over, name what it buys. An idea that merely sounds thorough — a layer, a config knob, an abstraction for one caller, a failure mode nobody named — is left behind, and the final plan may be SIMPLER than the winner. The judges scored complexityFit for exactly this: the winner was chosen on quality, and a high score there does not mean the plan was the right size.\nNote key tradeoffs. Mark it pending approval.\nWinner (complexityFit ${winner.fit}): ${JSON.stringify(winner.plan)}\nOther on-task plans: ${JSON.stringify(onTaskPlans.slice(1).map(s => ({ lens:s.lens, score:s.score, complexityFit:s.fit, plan:s.plan })))}`,
      { label:'synthesize', phase:'Synthesize', schema:PLAN_SCHEMA })
return { winningLens: winner.lens, ranked: scored.map(s => ({ lens:s.lens, onTask:s.onTask, score:s.score, complexityFit:s.fit, eff:s.eff })), plan: final, ...(final ? {} : { draft: winner.plan }), unjudged, failed }
```

## `--deep` → `deep.md`

Default (no flag) = tournament only, above. When `--deep` is set, run the post-tournament sequential Planner→Architect→Critic validation loop; it widens itself to a pre-mortem plus an expanded test plan on auth, security, migration, destructive, PII or API-break signals. Full protocol — steps, quality floors, output format, state persistence, `--architect/--critic codex` provider overrides — is in `deep.md`. Read it only when the flag is present.

## Pre-Execution Gate → `pre-execution-gate.md`

When an execution keyword (`implement`/`implement --from goal`/`implement --from goal`) appears with a ≤15-word prompt and NO concrete anchor (file path, symbol, issue #, code block, error, numbered steps), the request is underspecified → redirect through `plan --deep` to scope it first. Bypass with a `force:`/`!` prefix. Full gate logic + anchor table + examples: `pre-execution-gate.md`.

## Quality techniques (adopted)
Apply to every plan (grafted from make-plan / writing-plans / task_planner):
- **Phase 0 — doc discovery first.** Read docs/examples/existing patterns; build an "Allowed APIs" list
  citing sources; flag non-existent/deprecated APIs. Fact-gathering subagents MUST return sources + exact
  signatures/paths + copy-ready snippet locations + confidence/gaps — reject & redeploy any that conclude
  without sources.
- **Frame steps as "COPY exact pattern from file:lines"**, not "transform existing code". Ban invented
  APIs / undocumented params.
- **No placeholders.** Ban TBD/TODO/"add error handling"/"similar to Task N"; each code step shows actual
  code + exact command + expected output.
- **Per-task Interfaces block** (Consumes/Produces, exact signatures+types) + **Global Constraints header**
  (version floors / naming / platform rules, once, applied to all).
- **Bite-sized TDD steps** with `- [ ]`: failing test → confirm fail → minimal impl → confirm pass → commit.
- **Master-ticket fields**: Definition of Done, Interface Contracts, NFRs (security/perf/logging),
  PR-reviewer checklist, "blueprint not production code".
- **Post-plan self-review**: spec-coverage gap scan, placeholder scan, cross-task type/name consistency.
- **Critical gaps**: where the task leaves a question that would change the plan, stop and ask
  instead of guessing — or route the user to `plan --stage spec`, which is that loop done properly.
