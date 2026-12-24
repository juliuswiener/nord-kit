#!/usr/bin/env node
// entfernte-werkzeuge.test.cjs -- no text of the kit names a tool that the `t` server no longer has.
// The server offers Bash, BashOutput, KillShell and lsp_diagnostics (mcp/tools-list.test.mjs pins that);
// a text that sends a reader to one of the 20 others sends it nowhere. Vault: backlog/nord/
// 21-werkzeuge-von-nord-core-ruft-kaum-jemand-auf-behalten-oder-entfernen (d-1129).
// ponytail: matches the tool names, not a paraphrase ("the python tool"). GAPS.md and CHANGELOG.md in the
// repo root are history and are not read; neither is rollen-abgleich.preset-rights.tsv, a copy from orch_tui.
//
//   node entfernte-werkzeuge.test.cjs    -> "N cases, M red", exit 1 when a case is red
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const PLUGINS = path.join(__dirname, "..", "..");
// Bare or with a prefix: `lsp_rename`, `mcp__plugin_nord-core_t__lsp_rename`.
const GONE = /(?<![A-Za-z0-9])(?:lsp_(?!diagnostics(?!\w))|ast_grep_|(?:python_repl|memory_save|docs_chat)(?!\w))/;

// What a model or a maintainer reads: every Markdown file and every workflow script of the plugins.
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" ? [] : e.isDirectory() ? walk(path.join(dir, e.name))
      : /\.(md|workflow\.js)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}
const hits = (text) => text.split("\n").flatMap((l, i) => (GONE.test(l) ? [`${i + 1}: ${l.trim().slice(0, 120)}`] : []));

let total = 0, red = 0;
function kase(id, name, ok, detail = []) {
  total++;
  if (!ok) red++;
  console.log(`${ok ? "ok  " : "RED "} ${id} ${name}`);
  if (!ok) for (const d of detail) console.log(`       ${d}`);
}

const files = walk(PLUGINS);
const rel = files.map((f) => path.relative(PLUGINS, f));
const must = ["TOOLING.md", "WORKERS.md", "ROUTING.md", "skills/orient/SKILL.md", "skills/review/references/repo-deep/security-lane.md"]
  .map((f) => path.join(path.basename(path.join(__dirname, "..")), f)).filter((f) => !rel.includes(f));
kase("S1", "the scan reads the texts that named the tools", must.length === 0, must);

const planted = ["`lsp_rename`", "mcp__plugin_nord-core_t__lsp_hover", "lsp_diagnostics_directory", "`lsp_*`", "ast_grep_search", "ast_grep_*", "python_repl", "mcp__plugin_nord-core_t__python_repl", "memory_save", "docs_chat"];
const missed = planted.filter((t) => hits(`use ${t} here`).length !== 1);
const kept = ["`lsp_diagnostics`", "mcp__plugin_nord-core_t__lsp_diagnostics", "the command `ast-grep`"].filter((t) => hits(`use ${t} here`).length !== 0);
kase("S2", "it finds a planted name and lets lsp_diagnostics and the ast-grep command pass", missed.length + kept.length === 0, [...missed, ...kept]);

const found = files.flatMap((f, i) => hits(fs.readFileSync(f, "utf8")).map((h) => `${rel[i]}:${h}`));
kase("T1", "no text names a removed tool", found.length === 0, found);

console.log(`${total} cases, ${red} red`);
process.exit(red ? 1 : 0);
