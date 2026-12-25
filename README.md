# nord — Claude Code marketplace

A personal Claude Code marketplace with five plugins of its own. It also lists third-party plugins by
reference, each pinned to one commit; `claude plugin install <name>@nord` pulls that commit from the upstream
repo. To take a newer one, read the changes and raise its `sha` in `.claude-plugin/marketplace.json`.

## Install

```sh
claude plugin marketplace add juliuswiener/nord-kit
claude plugin install nord-core@nord   # skills (plan, implement, review, research, …), agents, task router, shell tool, statusline
claude plugin install nord-ee@nord     # electronics reference, Vivado FPGA builds
claude plugin install nord-dev@nord    # Dart, module organization
claude plugin install nord-web@nord    # web pages and PDFs as text or image, on your own machine
claude plugin install exa@nord         # Exa web search and page fetch, billed per call by Exa
```

Restart the session after an install or update.

## Requirements

- Claude Code, git, and Node 20 or newer.
- `nord-core` texts name search tools from the plugin `nord-mem`, which this marketplace does not deliver;
  skip those steps without it.
- The model class `worker` needs a proxy that maps it to a model, and that model may cost money:
  [WORKERS.md](plugins/nord-core/WORKERS.md).
- `nord-web` needs local tools: [its README](plugins/nord-web/README.md).
- `exa` needs `jq` and an API key. `plugins/exa/bin/headers.sh` fetches the key with one command; replace
  that command with your own secret store.

Statusline (optional): `nord-core` copies it to `~/.claude/hud/` at session start. Switch it on in
`~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "node $HOME/.claude/hud/nord-hud.mjs" }
```

Settings through environment variables, with their defaults, and the two that send text to an outside model:
[TOOLING.md](plugins/nord-core/TOOLING.md#environment-variables).

## Update

```sh
claude plugin marketplace update nord
claude plugin update nord-core@nord
```

## Develop and check

```sh
(cd plugins/nord-core/mcp && npm ci)          # once per clone
node bin/tor.cjs                              # the gate: runs the test files one by one
(cd plugins/nord-core/mcp && npm run build)   # after a change in mcp/src
(cd plugins/nord-core/mcp && npm run smoke)   # asks the built server for its tools
```

Some tests of the work package read two private repositories, `~/00_projects/169_orch_tui/orch_tui` and
`~/00_projects/vault`. Without them the gate shows a line `NICHT GEPRUEFT` for each part it left out and
stays green.

A push to `main` is a release. Order of the steps and the way back: [TOOLING.md](plugins/nord-core/TOOLING.md).
`bin/new-project` creates a new project from `projektvorlage/`.
