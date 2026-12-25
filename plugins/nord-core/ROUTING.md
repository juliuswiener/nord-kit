# NORD ROUTER

Where several tools overlap, pick the named one. Do not improvise among duplicates.

<!-- instructor-only -->
## Role — exactly one per worker

| The task is | Preset | Rights |
|---|---|---|
| judge code, change nothing | `reviewer` | read + web |
| answer from code + web | `researcher` | read + web |
| make the change, run the tests | `implementer` | read + edit + shell |
| reproduce and localise a failure | `debugger` | read + edit + shell |
| qualify a ticket and plan its build | `qualifier` | read + edit + shell + Workflow (plan tournament); the vault stays yours |
| a cheaper worker already failed | `expert` | read + web, frontier model, high effort |

No row fits → the task is not sharp enough to hand over yet.

Roles exclude each other; skills add up. Anything that RESTRICTS is a role, never a skill.

## Memory

Before non-trivial planning, read the decisions in the vault (`~/00_projects/vault`; for an entry `bin/context <slug>`).
Run `mcp__plugin_nord-mem_mcp-search__search` only when the vault names nothing. Note key decisions after.
Run it yourself before you hand work over. A worker may look things up too, but its context comes from its brief.

## Delegation — every spawn

- Pin four fields: **objective** · **output format** · **tools + budget** · **boundaries**.
- Distinct scope per subagent. Never two on overlapping work.
<!-- /instructor-only -->

## Tool

`†` runs in the main session only.
<!-- instructor-only -->
It fans out through `Workflow` or subagents. A worker is denied `Workflow`
unless its preset is `qualifier`, and `Task`/`Agent` by every policy.
<!-- /instructor-only -->

A row binds you only when your tool list holds what it needs. If it lacks one, skip the row, do not retry, and say so in your report.

- Needs `Skill`: every skill row.
- Needs a shell: `verify`, `interactive`, `orient`, `bin/context`.
- Needs `Workflow` (in orch only the instructor and the qualifier hold it): `plan` without a stage, `research`, `review --deep`, `cleanup --remove`. Calling such a skill (a row of this router or a slash command) is the explicit request the `Workflow` tool description asks for: start the workflow without asking again.

| Task | Default | When other | Do NOT use |
|---|---|---|---|
| **Plan** — what to build, and how | `nord-core:plan` — the tournament, returns one plan. Das Turnier startet viele Agenten, rund 15-fache Token | `--stage ideas` (idea board) · `--stage shortlist` (ranked, weak ones killed) · `--stage spec` (one question per round until requirements are pinned) · `--deep` (Planner→Architect→Critic after the tournament) | make-plan, ralplan, superpowers brainstorming |
| **Implement** — anything behind a test/compiler/lint gate | `nord-core:implement` — `--from task` (one story; **the only cell a worker may drive**) | `--from goal` (decompose, run until all green) · `--from plan` (split comes from a finished plan) · `+ --parallel` (disjoint stories concurrently) | self-verify loops, LLM-judge gates, do, executing-plans |
| **Review** — a change, a codebase, or a plan | `nord-core:review` — one pass over the diff | `--scope repo` (whole tree) · `--scope plan` (before anyone builds it) · `--lens security\|a11y\|claims` · `--deep` (parallel specialists, then a verifier: every finding for `diff`, only the high and critical ones for `repo`) | `/code-review`, `/security-review` (denied — same job, three entry points), elite-code-reviewer, trusting a green suite, believing the docs |
| **Cleanup** | `nord-core:cleanup` — **no default**, say which | `--remove` (dead code, verified safe first) · `--move files\|modules` (relocate) · `/simplify` (quick) | ai-slop-cleaner |
| **Diagnose** — why does it behave this way | `nord-core:diagnose` — competing hypotheses, ending at the one probe that settles it | the `debugger` agent when you can already reproduce and localise it | systematic-debugging · applying the fix from here (that is `implement`) |
| **Research** | `nord-core:research` — this repo, local only. Das Turnier startet viele Agenten, rund 15-fache Token | `--web` (docs, APIs, specs) · native WebSearch/WebFetch as fallback | other plugins' research skills, autoresearch |
| **Orient in a repo** | `nord-core:orient` — ranks symbols by PageRank, no build, runs anywhere | `smart_outline` (one file) · `graphify` (what depends on what; needs a built graph) · `deepinit` † (writes AGENTS.md) | `learn-codebase` — reads every file in full · reading files just to orient |
| **Start work on a vault entry** | `~/00_projects/vault/bin/context <slug>` — the ticket, the rules that can fire here, the files, their neighbourhood and tests, the decisions governing those paths, recent commits, open claims, blockers | `--budget N` to cut from the bottom · `--json` | grepping the vault for related notes — the decisions that govern these paths are not linked from the entry, so search does not find them |
| **Verify** | `nord-core:verify` | — | claiming done without evidence |
| **Commit message** | `nord-core:commit-message` — writes it, does **not** commit | — | writing one ad hoc |
| **Command needs a TTY** | `nord-core:interactive` | — | asking the user to run it elsewhere |
| **Abort a loop** | `nord-core:abort` | — | deleting `.nord/state` by hand |
| **Change or replace a tool** | `TOOLING.md` | — | editing `src/` only, trusting a green suite |

<!-- instructor-only -->
## Not loaded

`nord-web`, `nord-dev` and `nord-ee` are off in `settings.json`. Their tools do not exist
here. Enable the plugin first.
<!-- /instructor-only -->
