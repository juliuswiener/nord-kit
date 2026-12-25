#!/usr/bin/env node
// skill-verweise.test.cjs — does every plugin path, skill and file that a skill text names exist?
// Run: node skill-verweise.test.cjs   (from plugins/nord-core/hooks, or by path)   exit 1 when a case is red
//
// Vault: backlog/nord/die-drei-lese-skills-von-nord-web-finden-ihr-eigenes-skript-nicht (AK1). The three readers of
// nord-web called `$CLAUDE_PLUGIN_ROOT/bin/nw`. Claude Code puts the path in for `${CLAUDE_PLUGIN_ROOT}` WITH braces,
// and only in the body of a skill, a command or an agent, when it loads the text. The plugin reference (read 2026-12-25):
// "The variables aren't present in the environment of commands Claude runs through the Bash tool"
// https://code.claude.com/docs/en/plugins-reference#where-each-variable-resolves
// In a worker of orch the variable IS set, to nord-core: a command that leans on it runs in the wrong plugin.
//
// Reads every Markdown file below skills/, commands/ and agents/ of every plugin; N3 also the READMEs and manifests.
// ponytail: a name in running prose is checked only when it carries a plugin prefix, stands in a "| Need | Use |" table,
// behind an arrow of the read-router, or on the list of retired names. Upgrade path: a mark-up for skill names.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const CORE = path.resolve(__dirname, "..");
const PLUGINS = path.dirname(CORE);
const inRepo = path.basename(PLUGINS) === "plugins"; // the cache holds one plugin per folder, in versions
const NOT_YET = { // reported, not red: Julius decides whether these plugins stay
  "nord-ee": "d-1173 is open (remove the parts taken from kicad-happy?)",
  "nord-dev": "d-1174 is open (remove the role texts and flutter-ui?)",
};
const PARKED = "skills/research/references/web-deep.md"; // says in its first line that its two agents do not exist
const RETIRED = { // a name some text once used -> what to call instead
  "doc-extract": "nord-web:pdf-extract", "pixel-read": "nord-web:visual-read", "flutter-ui-ux": "nord-dev:flutter-ui",
  "deep-interview": "nord-core:plan --stage spec",
};

const isDir = (d) => fs.existsSync(d) && fs.statSync(d).isDirectory();
const walk = (dir) => !isDir(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.name === "node_modules" ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : /\.md$/.test(e.name) ? [path.join(dir, e.name)] : []);

const plugins = (inRepo ? fs.readdirSync(PLUGINS) : [path.basename(CORE)]).map((d) => path.join(PLUGINS, d))
  .filter((d) => fs.existsSync(path.join(d, ".claude-plugin", "plugin.json")))
  .map((root) => ({ root, name: JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8")).name }));
for (const p of plugins) {
  p.texts = ["skills", "commands", "agents"].flatMap((k) => walk(path.join(p.root, k)));
  p.names = new Set(["skills", "commands", "agents"].flatMap((k) => isDir(path.join(p.root, k)) ? fs.readdirSync(path.join(p.root, k)) : []).map((n) => n.replace(/\.md$/, "")));
}
const everyName = new Set(plugins.flatMap((p) => [...p.names]));

// ---- the checks: (plugin, file relative to its root, text) -> ["line: what"] ----
const each = (text, fn) => text.split("\n").flatMap((l, i) => fn(l).map((h) => `${i + 1}: ${h}`));
// Claude Code loads these three itself and fills the path in; a file next to a SKILL.md is read with Read, as it is.
const isBody = (rel) => /^skills\/[^/]+\/SKILL\.md$|^(commands|agents)\//.test(rel);
const VAR = /\$\{?CLAUDE_(?:PLUGIN_ROOT|PLUGIN_DATA|SKILL_DIR)\}?/g;
const variable = (p, rel, text) => each(text, (l) => [...l.matchAll(VAR)].flatMap(([v]) =>
  !/^\$\{\w+\}$/.test(v) ? [`${v} is not filled in without braces`] : !isBody(rel) ? [`${v} is not filled in here: Claude reads this file with Read`] : []));
const rooted = (p, rel, text) => each(text, (l) => [...l.matchAll(/\$\{?CLAUDE_PLUGIN_ROOT\}?\/([\w./-]*\w)/g)].flatMap((m) =>
  fs.existsSync(path.join(p.root, m[1])) ? [] : [`${m[1]} is not in ${p.name}`]));
const qualified = (p, rel, text) => rel === PARKED ? [] : each(text, (l) => plugins.flatMap((q) =>
  [...l.matchAll(new RegExp(`(?<![\\w-])${q.name}:([a-z][a-z0-9-]*)`, "g"))].flatMap((m) => q.names.has(m[1]) ? [] : [`${m[0]} does not exist`])));
const title = (p, rel, text) => {
  const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
  return !skill ? [] : each(text, (l) => { const m = /^# `?([a-z]+(?:-[a-z0-9]+)*)`? —/.exec(l); return m && m[1] !== skill[1] ? [`the title says ${m[1]}, the skill is ${skill[1]}`] : []; });
};
// "| Need | Use |": the cell below Use (or Reader) names what to call. One word in backticks or bold, options behind it.
const useCell = (p, rel, text) => {
  let col = -1;
  return each(text, (l) => {
    if (!l.startsWith("|")) { col = -1; return []; }
    const cells = l.split("|").slice(1, -1).map((c) => c.trim());
    if (col < 0) { col = cells.findIndex((c) => /^(Use|Reader)$/.test(c)); if (col < 0) col = Infinity; return []; }
    return [...(cells[col] || "").matchAll(/(?:`|\*\*)([a-z][a-z0-9-]*)(?: --[^`*]*)?(?:`|\*\*)/g)].flatMap((m) => everyName.has(m[1]) ? [] : [`the table sends to ${m[1]}, which does not exist`]);
  });
};
const arrow = (p, rel, text) => rel !== "skills/read-router/SKILL.md" ? [] : each(text, (l) =>
  [...l.matchAll(/→\s+([a-z]+-[a-z-]+)/g)].flatMap((m) => p.names.has(m[1]) ? [] : [`the router hands over to ${m[1]}, which does not exist`]));
const retired = (p, rel, text) => each(text, (l) => Object.entries(RETIRED).flatMap(([old, now]) =>
  new RegExp(`(?<![\\w-])${old}(?![\\w-])`).test(l) ? [`${old} is now ${now}`] : []));
// A path is meant from the file, from its skill, from a skill named on the same line, from the plugin, or from plugins/.
const PATH = /(?<![\w./}~<>-])((?:references|scripts|assets|templates|bin|skills|hooks|agents|commands|workflows)\/[\w./-]*\.(?:md|[cm]?js|py|sh|tsv|json))\b/g;
const files = (p, rel, text) => each(text, (l) => {
  const skills = [rel.split("/")[0] === "skills" ? rel.split("/")[1] : "", ...[...p.names].filter((n) => l.includes("`" + n + "`"))].filter(Boolean);
  const from = [path.dirname(path.join(p.root, rel)), p.root, PLUGINS, ...skills.map((s) => path.join(p.root, "skills", s))];
  const links = [...l.matchAll(/\]\((?!\w+:)([^)\s#]*[./][^)\s#]*)(?:#[^)]*)?\)/g)].flatMap((m) => fs.existsSync(path.join(from[0], m[1])) ? [] : [`the link to ${m[1]} leads nowhere`]);
  return [...links, ...[...l.matchAll(PATH)].flatMap((m) => from.some((d) => fs.existsSync(path.join(d, m[1]))) ? [] : [`${m[1]} does not exist`])];
});

let total = 0, red = 0;
function kase(id, name, ok, detail = []) {
  total++;
  if (!ok) red++;
  console.log(`${ok ? "ok  " : "RED "} ${id} ${name}`);
  if (!ok) for (const d of detail) console.log(`       ${d}`);
}

// ---- controls: the scan reaches every plugin, and every check finds what it is for and lets the right form pass ----
const reached = inRepo ? ["nord-core", "nord-web", ...Object.keys(NOT_YET).filter((n) => isDir(path.join(PLUGINS, n)))] : [];
kase("S1", "the scan reads the texts of every plugin next to nord-core", reached.every((n) => plugins.some((p) => p.name === n && p.texts.length)), reached);
const core = plugins.find((p) => p.name === "nord-core");
const probe = { root: CORE, name: "nord-core", names: new Set([...core.names, "web-scrape"]) };
const S = "skills/orient/SKILL.md", R = "skills/review/references/x.md", ROUTER = "skills/read-router/SKILL.md";
const probes = [ // check, file, line, hits expected
  [variable, S, 'bash "$CLAUDE_PLUGIN_ROOT/bin/nw"', 1], [variable, S, 'bash "${CLAUDE_PLUGIN_ROOT}/bin/nw"', 0], [variable, "agents/a.md", "${CLAUDE_PLUGIN_ROOT}/x", 0],
  [variable, R, 'bash "${CLAUDE_PLUGIN_ROOT}/bin/nw"', 1], [variable, R, "nw pixel <url>", 0],
  [rooted, S, "${CLAUDE_PLUGIN_ROOT}/scripts/skill-lock.cjs", 0], [rooted, S, "${CLAUDE_PLUGIN_ROOT}/scripts/gone.cjs", 1],
  [qualified, S, "`nord-core:review`, nord-core:debugger", 0], [qualified, S, "call `nord-core:gone`", 1], [qualified, PARKED, "nord-core:gone", 0],
  [title, S, "# orient — where am I", 0], [title, S, "# lost — where am I", 1], [title, R, "# lost — where am I", 0],
  [useCell, R, "| Need | Use |\n|---|---|\n| a | `review --scope repo` |\n| b | **this skill** |\n| c | Read + inline |", 0], [useCell, R, "| Need | Use |\n|---|---|\n| a | `gone` / `review` |\n\n| Need | When |\n|---|---|\n| a | `gone` |", 1],
  [arrow, ROUTER, "x → web-scrape --stealth", 0], [arrow, ROUTER, "x → gone-read (costly)", 1],
  [retired, R, "use pixel-read here", 1], [retired, R, "a pixel-reader", 0],
  [files, R, "see `references/diff.md`, [d](diff.md), [w](https://x.y/z.md), [t](url)", 0], [files, R, "see `references/gone.md` and [d](gone.md)", 2],
  [files, "agents/a.md", "`implement` (its `references/test-strategy.md`)", 0],
];
const wrong = probes.filter(([check, rel, line, n]) => check(probe, rel, line).length !== n).map(([check, rel, line, n]) => `${check.name} on ${JSON.stringify(line)} in ${rel}: ${n} expected, got ${JSON.stringify(check(probe, rel, line))}`);
kase("S2", `the checks find what they are for and nothing else (${probes.length} probes)`, wrong.length === 0, wrong);

// ---- the texts ----
const open = [];
function scan(id, name, checks, also = () => []) {
  const hits = plugins.flatMap((p) => [...p.texts, ...also(p)].flatMap((f) => {
    const rel = path.relative(p.root, f), text = fs.readFileSync(f, "utf8");
    return checks.flatMap((c) => c(p, rel, text)).map((h) => ({ plugin: p.name, line: `${p.name}/${rel}:${h}` }));
  }));
  open.push(...hits.filter((h) => NOT_YET[h.plugin]).map((h) => `${id} ${h.line}`));
  const here = hits.filter((h) => !NOT_YET[h.plugin]).map((h) => h.line);
  kase(id, name, here.length === 0, here);
}
scan("N1", "a plugin path stands in braces, in a text where Claude Code fills it in, and leads to a file", [variable, rooted]);
scan("N2", "every skill and agent that a text sends to exists", [qualified, title, useCell, arrow]);
const market = path.join(PLUGINS, "..", ".claude-plugin", "marketplace.json");
scan("N3", "no text, README or manifest uses a retired skill name", [retired], (p) => [
  ...[path.join(p.root, "README.md"), path.join(p.root, ".claude-plugin", "plugin.json")].filter((f) => fs.existsSync(f)), ...(p.name === "nord-core" && inRepo && fs.existsSync(market) ? [market] : [])]);
scan("N4", "every file that a text names exists", [files]);

if (open.length) console.log(`\nnot counted, ${Object.entries(NOT_YET).map(([n, why]) => `${n}: ${why}`).join("; ")}:\n${open.map((l) => `       ${l}`).join("\n")}`);
console.log(`${total} cases, ${red} red, ${open.length} open`);
process.exit(red ? 1 : 0);
