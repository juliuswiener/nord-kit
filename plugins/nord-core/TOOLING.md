# NORD TOOLING — changing, disabling or replacing a tool

How to touch the tool surface without silently breaking it. NOT injected per session — this is
a rare activity and does not belong in every context window; ROUTING.md carries the pointer.
Edit here in nord-kit and release it (checklist below); Claude Code runs the cached copy, not this one.

nord-kit is the only tree that is edited. Anything elsewhere on this machine that looks like
a nord-core source tree is not one — do not edit it, and do not create a second.

Every rule below is here because it already failed once, and each carries the measurement.

## Probe first, then change, then probe again

```sh
printf '%s\n' \
 '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"p","version":"0"}}}' \
 '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
 '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
 | node bridge/mcp-server.cjs
```

`(cd mcp && npm run smoke)` wraps this with assertions; `(cd mcp && npm run smoke:selftest)`
proves those assertions can fail. Run it right after `(cd mcp && npm run build)` produces the bundle.

**Receipt:** from 1.18.0 until 2026-08-09 that request answered JSON-RPC -32603 and all 55 tools
were unreachable. Nobody noticed for three releases. The probe finds it in under a second.

## Rules

- **Probe the BUILT artifact, not `src/`.** Every test ran against `src/`; nobody ever spoke
  JSON-RPC to `bridge/mcp-server.cjs`, so a completely dead surface was invisible to a green suite.
- **A guard must not build its fixture at collection time.** `standalone-listtools.test.ts` called
  `buildListToolsResponse('')` in the describe body. When the bug hit, the file crashed during
  collection and its 13 tests never registered — the guard was disabled by the exact bug it existed
  to catch. In `beforeAll` the same failure reports 2 failed / 16 skipped of 18 registered tests.
- **Floor the COUNT and pin the NAMES.** The shipped surface went 49 (1.9.0) → 15 (1.14.2–1.17.0)
  → 0 (1.18.0+) and no test caught either transition; the floor said 33 while the truth was 55. A
  floor catches mass loss, named assertions catch the one tool you cared about. `mcp/smoke.mjs` holds the
  exact list (`TOOL_NAMES`), which is both.
- **`schema`, never `inputSchema`.** Both servers read `.schema`, and it must be a Zod raw shape,
  not `z.object(...)`. A raw JSON-Schema object here is what took the registry down.
- **One malformed tool must not take the registry down.** `zodToJsonSchema` now degrades to an
  empty schema instead of throwing, so the blast radius of a bad tool is that tool.
- **A category IS a kill-switch blast radius.** `customTools` was tagged `PYTHON`, so
  `NORD_DISABLE_TOOLS=python` silently dropped the shell along with the Python tool of that time.
  Name a category for what you would want to turn off together, not for what the code imports. Verify with
  a set difference, never a count: a count-only check is green when the wrong tool disappears.
- **An `external:` dependency has to exist on the machine, and at the pinned version.** The
  plugin payload ships **no `node_modules`**. A package in the build's `external:` array is resolved
  at runtime through the `NODE_PATH` that the bundle's banner derives from `npm root -g`. Declaring it
  in `package.json` gets it into the source repo's tree and nowhere else. The bundle needs no such
  package today; keep it that way. Measured 2026-08-10 on the structural search tools, removed since:
  their package was declared, installed locally and absent globally, so both answered `Cannot find
  package` on every machine. A later global version knew 5 languages instead of 24, and the tools
  reported `No matches found`. A wrong version is worse than a missing one, because a missing one says so.

- **`lsp_diagnostics` asks docker only in a project with a `devcontainer.json`.** A container started
  without one (`--override-config`) is not found by its label: name it in `NORD_LSP_CONTAINER_ID`.
- **Two name forms, one per path. Never write both in one file.**

  | path | form | appears in |
  |---|---|---|
  | Agent SDK (`src/index.ts`) | `mcp__t__X` | `allowedTools`, `getNordToolNames()` |
  | plugin-loaded Claude Code | `mcp__plugin_nord-core_t__X` | `agents/*.md`, settings allow/deny, external consumers |

  Measured over `~/.claude/projects`: ~179k tool_use blocks carry the plugin form, zero carry the
  bare form. A consumer that guesses wrong emits an allow-list entry matching nothing — and an
  allow-list that matches nothing fails silently, in the direction of no capability at all.
- **Frontmatter `tools:` is an ALLOWLIST, not an addition.** Removing a tool without adding its
  replacement leaves that agent with nothing. All 5 agents pin `mcp__plugin_nord-core_t__Bash` in
  `tools:`; none pins native `Bash` (measured 2026-12-23: `grep '^tools:' agents/*.md`). Agents with no
  `tools:` line inherit everything, which is a different rule — check which kind you are editing.
- **Disabling a native tool disables everything keyed to its NAME.** Enumerate before flipping:
  hook matchers, `permissions.deny` patterns, env skip-lists. Measured here with an isolated
  project-level hook:

  ```
  matcher "Bash"                                → fired for Bash only
  matcher "Bash|mcp__plugin_nord-core_t__Bash"  → fired for both
  ```

  So `guard-rm.py`, the graphify hook, ~17 `Bash(...)` deny rules and `CLAUDE_MEM_SKIP_TOOLS` do
  **not** cover an MCP shell until their matcher names it. Write down what is no longer enforced,
  in the document the user actually reads.
- **Port logic, do not transcribe it.** `pretooluse-validate-bash.py` looked like protection and
  was never registered in `hooks.json`. Its protected-path regex interpolates `/`, so measured
  against the original: `rm -rf dist/` → DENY, `rm -rf build/` → DENY, while `rm -rf "$HOME"` →
  ASK — and an MCP handler has no channel to ask, so ASK means execute. A literal port would have
  blocked routine cleanup and permitted the one thing worth blocking.
- **Budget the schema for your CHEAPEST consumer.** ≤1 required parameter, ≤7 properties, a short
  description. The class `worker` may be a small model; see
  `skills/implement/references/gate-pattern.md` on verbose schemas and tool selection. Verify by
  A/B with a deliberately bloated third arm — if that arm does not score worse, the harness is not
  sensitive enough for "no difference" to mean anything.
- **Delete the dead guard in the same commit.** Unregistered protection reads as active protection
  to the next auditor.
- **The version travels with the payload.** `marketplace.json` advertised 1.18.0 while
  `plugin.json` said 1.20.0. Bump both in one commit.

## Checklist

1. `(cd mcp && npm run smoke)` — record the BEFORE surface.
2. `node scripts/plugin-copies-diff.mjs` — record existing drift, so new drift is distinguishable.
3. Make the change in `mcp/src/`; add or update the named assertion for it.
4. `(cd mcp && npm run typecheck)`. It ends with exit 0; every `error TS` line is a finding.
   The type-only file `src/tools/types.ts` is erased from the bundle, so the metafile closure of
   2026-09-06 missed it; it was restored from `juliuswiener/nord-core` at `2e531ad` (2026-11-09).
5. `(cd mcp && npm run build)`, then `node bin/tor.cjs` from the repo root. That is the gate
   (`.orch-gate.json`): it runs every `*.test.cjs` and `*.test.mjs` in the repo, against the built files.
   It runs only parts of `scripts/cochange.test.cjs`; after a change to `cochange.cjs` run that file by hand.
6. `(cd mcp && npm run smoke)` on the built bundle — diff against step 1. An unexplained count change
   is the finding.
7. Bump `plugin.json` **and** `marketplace.json` in the same commit. An unchanged number ships nothing:
   `claude plugin update` answers "already at the latest version" and keeps the old copy.
8. Commit to `main`, tag that commit with the new number and push both:
   `git tag nord-core-v1.74.4 && git push origin main nord-core-v1.74.4`. A rollback restores from the tag.
   The marketplace resolves `nord-core` to `./plugins/nord-core` inside this repository, so this push is
   what ships.
9. `claude plugin marketplace update nord`, then `claude plugin update nord-core@nord`. This creates the
   new versioned cache dir and points `installed_plugins.json` at it; copy nothing by hand.
10. Restart one session and confirm the tool is listed and callable.
11. `node scripts/plugin-copies-diff.mjs` — exit 0 means source, marketplace clone and cache agree.

## Rollback

A release is taken back by a newer release. Do not reuse the number of the bad one (step 7).

1. Restore the plugin from the last good release. A release is many commits (15 to 185 in the last ones),
   so reverting one of them is not enough:
   `git restore --source=nord-core-v<good> --staged --worktree -- plugins/nord-core`. This also takes back
   files the bad release added, and the old version number. Releases up to 1.74.3 have no tag: take the
   commit that set the number (`git log --oneline -- plugins/nord-core/.claude-plugin/plugin.json`).
   A change outside `plugins/nord-core` stays; look at `git diff --stat nord-core-v<good>`.
2. Set a number above the bad one in `plugin.json` and `marketplace.json`: after a bad 1.75.0, 1.75.1.
3. Steps 5 to 11 above.

Until the fix is out, `claude plugin disable nord-core@nord` switches the plugin off on one machine, with
its hooks and guards; `claude plugin enable nord-core@nord` switches it back on.

Tried on 2026-12-25 in a throwaway `CLAUDE_CONFIG_DIR`, with a local bare repo as the marketplace: bad
release, revert of one commit, higher number, update, and an unchanged number that did not arrive. The old, lower
number installs too, but from its old cache dir: new text under it did not arrive. Restoring the tree over several
commits was tried in a clone of this repository, without the update after it. **Not tried:** the
GitHub remote, auto-update at session start, the restart (step 10), and what a running session does before it.

## Do NOT

- Do NOT ship a tool-surface change without a before/after probe diff.
- Do NOT edit the cache or the marketplace clone. Three copies exist; the CACHE is what runs, and only
  a release changes it for good.
- Do NOT rename a tool and re-categorise it in the same commit — you lose the ability to tell
  which one moved the surface.
- Do NOT trust a green suite as evidence that a tool works. It says the code compiles and the unit
  behaves; it says nothing about whether the shipped server can answer.
- Do NOT probe an `external:` dependency from inside the repo. `node -e "require('<pkg>')"`
  succeeds there via the local `node_modules` and says nothing about the deployed plugin, which has
  none. Probe from `/tmp` with `NODE_PATH=$(npm root -g)`, or against the cache bundle.
- Do NOT read "0 calls" as "not wanted". Measured 2026-08-10: 7 calls to the structural search tools
  across 11,243 sessions — and both implementations were simply broken. Call the tool before you cut
  it.
