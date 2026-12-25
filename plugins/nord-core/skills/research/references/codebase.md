---
name: research
description: "Parallel codebase investigation: decomposes a research goal into 3-7 staged hypotheses, tier-routes each stage to haiku/sonnet/opus based on complexity, fires up to 16 agents concurrently, cross-validates findings for contradictions and gaps, and emits a structured report. Use for 'deep investigate', 'parallel research codebase', 'how does X work across the repo', 'find all patterns of Y', 'analyze authentication system', 'trace data flow', 'comprehensive codebase analysis'. CODEBASE-ONLY — no web search; local file reads, grep, and code analysis only."
argument-hint: "[AUTO:] <research goal> | status | resume [<session-id>] | list | report <session-id> | cancel"
---

# nord-research — parallel codebase investigation

Decomposes a codebase research goal into independent hypotheses, routes each to the right model tier, fires them concurrently, then cross-validates findings before synthesizing a structured report.

**Scope: CODEBASE ONLY.** This skill investigates local source code via file reads, grep, bash, and git. It does NOT search the web. For web/ideation research use `plan --stage ideas`. For architectural audit with security/perf/CI lanes use `review --scope repo --deep`.

Needs the Workflow tool in your tool list. That holds for a run, not for `status`, `list`, `report` or `cancel`.
If the tool is not there, do not retry: say in your report that this mode could not run and why
(in orch only the instructor and the qualifier hold Workflow).

---

## When to use vs alternatives

| Need | Use |
|---|---|
| "How does X work across the whole codebase?" | **this skill** |
| "Find all usages/patterns of Y" | **this skill** |
| "Trace data flow / auth flow / error path" | **this skill** |
| "What does this module do?" (single file) | Read + Claude inline |
| Full pre-release health audit (12+ lanes) | `review --scope repo --deep` |
| Quick single-pass critique | `review --scope repo` |
| Web / industry / concept research | `plan --stage ideas` |

---

## Commands

| Invocation | Action |
|---|---|
| `/nord-core:research <goal>` | Standard run with user checkpoints after decompose |
| `/nord-core:research AUTO: <goal>` | Fully autonomous until `[PROMISE:RESEARCH_COMPLETE]` |
| `/nord-core:research status` | Show current session progress from state.json |
| `/nord-core:research resume [<session-id>]` | Continue an interrupted run of this session |
| `/nord-core:research list` | List all sessions in `.nord/research/` |
| `/nord-core:research report <session-id>` | Regenerate report from existing session state |
| `/nord-core:research cancel` | Cancel current session |

---

## Pre-Pipeline Steps (mandatory)

### 1. Command Routing

Parse `args` before touching the Workflow:

- **`status`** — `cat .nord/research/$(ls -t .nord/research | head -1)/state.json` and display progress.
- **`list`** — `ls -lt .nord/research/` + read each `state.json` for id/goal/status summary; display table.
- **`resume [id]`** — call `Workflow({ scriptPath, resumeFromRunId, args })` with the `runId`, script path and args of the run as the Workflow tool reported them. Same session only, and stop the prior run first. The script writes no partial state: in another session, start a new run with the same goal.
- **`report <id>`** — read `.nord/research/<id>/state.json` + all stage markdown files; generate report inline without re-running Workflow.
- **`cancel`** — write `"status": "cancelled"` into the current `state.json`. Stop.
- **`AUTO: <goal>`** — strip prefix, set `autoMode: true`, proceed to Workflow.
- **anything else** — treat entire input as `goal`, `autoMode: false`.

Do NOT run the Workflow for status/list/report/cancel.

### 2. AUTO Mode Setup

If `autoMode` is true, state the iteration counter upfront:

```
[RESEARCH + AUTO — ITERATION 1/10]
Goal: <goal>
Proceeding autonomously until [PROMISE:RESEARCH_COMPLETE] or max iterations.
```

### 3. Session Directory

Before invoking Workflow, create the session directory:

```bash
SESSION_ID="research-$(date +%Y%m%d)-$(openssl rand -hex 3)"
mkdir -p ".nord/research/$SESSION_ID/stages"
mkdir -p ".nord/research/$SESSION_ID/findings/raw"
mkdir -p ".nord/research/$SESSION_ID/findings/verified"
echo "$SESSION_ID"
```

Pass the id it prints to Workflow as `args.sessionId`, and type it in place of `<sessionId>` in every command below:
each call is a new shell, and the variable is empty there.

---

## Workflow Invocation

The full Workflow script: stage construction, tier routing, the agent prompts and the
cross-validation pass. Read when changing how the pipeline is built, not to run it.

See `codebase/workflow-invocation.md`.

## Post-Pipeline Steps (mandatory)

### 1. Write Session State

After Workflow returns, persist state before presenting results. `status` and `list` show this file later, so take
both states from the result, never from the template:

- `status`: `blocked` when `failed` is not empty (an agent gave no answer), else `complete`. A stage named in `failed`
  is `failed` in `stages`.
- `verification.status`: `passed` for the verdict `VERIFIED`, `failed` for `CONFLICTS`, `pending` for
  `verification: null` (nothing was cross-validated).

```bash
# Write state.json
cat > ".nord/research/<sessionId>/state.json" << 'EOF'
{
  "id": "<sessionId>",
  "goal": "<goal>",
  "status": "<complete|blocked>",
  "mode": "standard|auto",
  "iteration": 1,
  "maxIterations": 10,
  "stages": [ ... ],
  "verification": { "status": "<passed|failed|pending>", "conflicts": [], "gaps": [] },
  "totalFindings": N,
  "droppedFindings": N,
  "createdAt": "<ISO>",
  "updatedAt": "<ISO>"
}
EOF

# Write per-stage markdown
for each stage result: write ".nord/research/<sessionId>/stages/stage-<id>.md"
# Write verified findings: ".nord/research/<sessionId>/findings/verified/findings.md"
# Write report: ".nord/research/<sessionId>/report.md"
```

### 2. Present Findings

If the result's `failed` is not empty, say so first: it names every agent that gave no answer. A stage named there was not investigated (status `failed` in state.json), which is not the same as 0 findings. With `verification: null` no cross-validation ran: write `Verification: NOT RUN`, never `VERIFIED`.

Group quality-gated findings by confidence (HIGH → MEDIUM → LOW):

```
## Research Findings — <goal>
Session: <sessionId> | Stages: N | Findings: M (dropped: K)
Verification: VERIFIED | CONFLICTS: [...] | NOT RUN

### HIGH Confidence
[FINDING:1-1] <title>
Evidence: <file>:<lines>

### MEDIUM Confidence
...

### Coverage Gaps
- <gap 1>
- <gap 2>
```

### 3. AUTO Mode Promise

If `autoMode` is true:

- All stages complete, verification passed, report written → emit `[PROMISE:RESEARCH_COMPLETE]`
- Missing critical evidence, access blocked, circular contradiction → emit `[PROMISE:RESEARCH_BLOCKED]`

---

## AUTO Mode Protocol

Loop control (max 10 iterations):

```
[RESEARCH + AUTO — ITERATION {{N}}/10]
State: {{status from state.json}}
Completed stages: {{ids}}
Failed agents: {{`failed` or 'none'}}
```

On each iteration:
1. Read `failed` in the last result
2. If it is not empty, relaunch with `resumeFromRunId` and the same args: calls before the first failed one come from cache, the rest run again, cross-validation included
3. If it is empty, the same args return the same result; to dig further, start a new run with a narrower goal
4. Update state.json
5. Check promise conditions

Promise conditions:
| Tag | Condition |
|---|---|
| `[PROMISE:RESEARCH_COMPLETE]` | All stages done + verification passed + report written |
| `[PROMISE:RESEARCH_BLOCKED]` | 3+ consecutive iterations yield 0 new findings, OR critical access blocked |

If max iterations hit without a promise: write partial report, emit `[PROMISE:RESEARCH_BLOCKED]` with summary of what's missing.

---

## Output Mode: JSON Schema (not free-text tags)

Stage agents return structured JSON validated against `FINDING_SCHEMA` — NOT free-text `[FINDING]`/`[EVIDENCE]`/`[CONFIDENCE]` tags. The schema is the single source of truth; no regex extraction is performed.

Expected agent response shape:

```json
{
  "stageId": 2,
  "findings": [
    {
      "id": "2-1",
      "title": "Auth tokens stored in localStorage",
      "analysis": "...",
      "evidence": [
        { "file": "/abs/path/src/auth.ts", "lines": "45-52", "content": "..." }
      ],
      "confidence": "HIGH",
      "confidenceReason": "Direct code evidence at cited lines"
    }
  ]
}
```

Quality gate — a finding is DROPPED if ANY of these fail:

| Check | Requirement |
|---|---|
| Evidence present | `evidence` array length >= 1 |
| Absolute path | `evidence[].file` starts with `/` |
| Confidence stated | `confidence` is `HIGH`, `MEDIUM`, or `LOW` |
| Reproducible | Another agent could verify from file + lines alone |

Dropped findings are counted (`droppedFindings`) but never shown in the report.

---

## Session State Format

`.nord/research/<session-id>/state.json`:

```json
{
  "id": "research-20240115-abc123",
  "goal": "Original research goal",
  "status": "in_progress | complete | blocked | cancelled",
  "mode": "standard | auto",
  "iteration": 3,
  "maxIterations": 10,
  "stages": [
    {
      "id": 1,
      "name": "Stage name",
      "tier": "LOW | MEDIUM | HIGH",
      "model": "haiku | sonnet | opus",
      "status": "pending | complete | failed",
      "findingsCount": 4,
      "findingsFile": "stages/stage-1.md",
      "completedAt": "ISO timestamp"
    }
  ],
  "verification": {
    "status": "pending | passed | failed",
    "conflicts": [],
    "gaps": [],
    "completedAt": "ISO timestamp"
  },
  "totalFindings": 12,
  "droppedFindings": 3,
  "createdAt": "ISO timestamp",
  "updatedAt": "ISO timestamp"
}
```

Directory layout:

```
.nord/research/<session-id>/
  state.json
  stages/
    stage-1.md          # raw findings from stage 1 agent
    stage-2.md
    ...
  findings/
    verified/
      findings.md       # quality-gated, cross-validated findings
  report.md             # final synthesized report
```

---

## Report Template

Written to `.nord/research/<session-id>/report.md` — structure in `codebase/report-template.md` (read at write-time).

---

## Tier Routing

Tier/model assignment table is in the Phase-1 decompose prompt above (LOW/haiku, MEDIUM/sonnet, HIGH/opus).

**Never down-tier to save cost on HIGH tasks.** Opus for architecture/causality is not optional — wrong model tier produces shallow findings with HIGH confidence, which the quality gate cannot catch.

---

## Troubleshooting

Common failure modes (verification loop, low-quality findings, AUTO-mode exhaustion, missing absolute paths) and fixes: `codebase/troubleshooting.md`.
