#!/usr/bin/env node
// nord-hud.test.cjs — the statusline only looks at the repo, it never writes to it.
// No framework. Run: node nord-hud.test.cjs
//
// A plain `git status` rewrites .git/index when a file's timestamp changed, and holds
// index.lock while it does: a `git add` or `git commit` at that moment fails with
// "index.lock: File exists". The statusline runs all the time, next to other agents.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync, spawnSync } = require("child_process");

const HUD = path.join(__dirname, "..", "hud", "nord-hud.mjs");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "nord-hud-test-"));
const repo = path.join(TMP, "repo");
const file = path.join(repo, "a.txt");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
  if (!ok) failed++;
}

function hud() {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(TMP, "cfg") };
  delete env.GIT_OPTIONAL_LOCKS;
  const r = spawnSync("node", [HUD], { input: JSON.stringify({ workspace: { current_dir: repo } }), env, encoding: "utf8" });
  return r.stdout.replace(/\x1b\[[0-9;]*m/g, "");
}

// git writes a new index file and renames it into place, so a rewrite shows as a new inode.
const index = () => fs.statSync(path.join(repo, ".git", "index")).ino;
// Same content, other timestamp: the state in which `git status` wants to refresh the index.
let tick = 0;
const touch = () => { const t = Date.now() / 1000 - 1000 + tick++; fs.utimesSync(file, t, t); };

execFileSync("git", ["init", "-q", "-b", "main", repo]);
fs.writeFileSync(file, "a\n");
git("add", "a.txt");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");

touch();
const control = index();
execFileSync("git", ["-C", repo, "status", "--porcelain"]);
check("control: a plain git status rewrites the index here", index() !== control, "the index stayed the same, so this test proves nothing");

touch();
const before = index();
const clean = hud();
check("the statusline leaves the index alone", index() === before, "it was rewritten, so index.lock was held");
check("a clean tree shows the branch without a marker", /⎇ main(?!\*)/.test(clean), JSON.stringify(clean));

fs.writeFileSync(file, "b\n");
check("a changed tree still shows the marker", /⎇ main\*/.test(hud()), JSON.stringify(hud()));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nnord-hud: all ok");
process.exit(failed ? 1 : 0);
