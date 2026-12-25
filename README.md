# nord — Claude Code marketplace

A personal Claude Code marketplace + the **nord-kit** plugin: curated skills, agents, a
canonical task-routing hook, a custom statusline (nord-hud), and MCP servers.

## Install

```sh
claude plugin marketplace add juliuswiener/nord-kit
claude plugin install nord-core@nord          # multi-agent skills, router, statusline (everyone)
claude plugin install nord-ee@nord            # optional: electronics reference, Vivado FPGA
claude plugin install nord-dev@nord           # optional: Dart and module organization
```
Then restart your Claude Code session (skills/hooks/statusline load at session start).

The kit is split into three plugins so you only load the descriptions you need:
**nord-core** (always), **nord-ee** (electronics reference, Vivado), **nord-dev** (Dart, module organization).

### Optional: enable the statusline (nord-hud)
The nord-router hook auto-copies `nord-hud.mjs` to `~/.claude/hud/`. To use it, set in
`~/.claude/settings.json`:
```json
"statusLine": { "type": "command", "command": "node $HOME/.claude/hud/nord-hud.mjs" }
```
Shows: `host · dir · ⎇branch · model · ctx% · 4h% ↻reset · wk% ↻reset · ▶agent · ⚙mode`.

### Optional: Exa web search
```sh
claude plugin install exa@nord                # web search and page fetch, billed per call by Exa
```
`bin/headers.sh` reads `EXA_API_KEY` through `mit-schluessel` (a local wrapper around Infisical) on each
connect. On another machine, replace that one command with your own secret store.

## What's inside (nord-kit)

- **Multi-agent skills** (Workflow-based): `review` (three axes: scope / lens / depth),
  `cleanup` (--remove / --move, no default), `plan` (four stages: ideas / shortlist / spec / plan),
  `implement` (deterministic-gate executor: `--from task|goal|plan`, `--parallel`).
- **nord-router** SessionStart hook — injects a canonical task-routing policy (one tool per job).
- **nord-hud** custom statusline.
- EE/hardware suite (KiCad, SPICE, distributor search, BOM, …), Rust/Python/Dart helpers,
  brainstorming + audit skills.

## Update

```sh
claude plugin marketplace update nord
claude plugin update nord-core@nord
```

The marketplace also lists common upstream plugins (oh-my-claudecode, claude-mem, superpowers,
the official LSP/dev plugins, …) by reference, so `claude plugin install <name>@nord` pulls them
from their upstream repos.
