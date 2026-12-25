#!/usr/bin/env node
// tor.cjs — the gate of this repo (.orch-gate.json): runs every *.test.cjs and *.test.mjs, one after the other.
// Run: node bin/tor.cjs [--list]
// A new test file is in it by itself. What does not run stands in AUSNAHMEN with its reason; bin/tor.test.cjs compares.
// One line per test (name, time); a red one shows its output's red lines, and what a test skipped is always shown.
// Red is an exit code, but also a red line or no output at all: node ends a test whose promise never settles with 0.
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const GRENZE_S = Number(process.env.TOR_GRENZE_S || 300);
// file -> why; `teile`: only these sections of it run, each as the one argument the file takes
const AUSNAHMEN = {
  "plugins/nord-core/scripts/cochange.test.cjs": {
    teile: ["regeln", "inkrementell", "amend", "ohneastgrep"],
    grund: "echt und paket bauen den Co-Change-Graphen aus der ganzen Geschichte von orch_tui: mehr als 5 Minuten, stumm. Von Hand nach einer Aenderung an cochange.cjs",
  },
};

const files = execFileSync("git", ["-C", ROOT, "ls-files", "-co", "--exclude-standard", "--deduplicate", "*.test.cjs", "*.test.mjs"], { encoding: "utf8" })
  .split("\n").filter((f) => f && require("node:fs").existsSync(path.join(ROOT, f)));
const how = (f) => (!AUSNAHMEN[f] ? "laeuft" : AUSNAHMEN[f].teile ? "teil" : "aus");
if (process.argv[2] === "--list") {
  for (const f of files) console.log([how(f), f, AUSNAHMEN[f]?.grund || ""].join("\t"));
  process.exit(0);
}

let group = 0; // the running test and its children: they go with it, and with the gate
const stop = () => { if (group) try { process.kill(-group, "SIGKILL"); } catch { /* all gone */ } };
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => { stop(); process.exit(1); });

function run(file, args) {
  return new Promise((done) => {
    const name = [file, ...args].join(" ");
    const t0 = Date.now();
    const s = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`;
    const p = spawn(process.execPath, [file, ...args], { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", late = false;
    group = p.pid;
    for (const x of [p.stdout, p.stderr]) x.setEncoding("utf8").on("data", (d) => { out += d; });
    const beat = setInterval(() => console.log(`...  ${s()}  ${name}`), 30000); // orch ends a gate that is silent for `silence`
    const limit = setTimeout(() => { late = true; stop(); }, GRENZE_S * 1000);
    // a child left behind would hold the pipes open: those of its group are killed, one in a group of its own loses them
    p.on("exit", () => { stop(); setTimeout(() => { p.stdout.destroy(); p.stderr.destroy(); }, 2000); });
    p.on("close", (code) => {
      clearInterval(beat); clearTimeout(limit); group = 0;
      const lines = out.split("\n");
      const why = lines.filter((l) => /^\s*(FAIL|RED|ROT)\b/.test(l));
      const mute = !out.trim();
      const red = code !== 0 || why.length > 0 || mute;
      console.log(`${red ? "ROT " : "ok  "} ${s()}  ${name}${late ? `  (Zeitgrenze ${GRENZE_S} s)` : red ? `  (Exit ${code}${mute ? ", keine Ausgabe" : ""})` : ""}`);
      const shown = lines.filter((l) => /^(skip |NICHT GEPRUEFT:)/.test(l));
      if (red) shown.push(...(why.length ? why : lines.filter(Boolean).slice(-8)));
      for (const l of shown) console.log(`       ${l.slice(0, 400)}`);
      done(red);
    });
  });
}

(async () => {
  const t0 = Date.now();
  let red = 0, n = 0;
  for (const f of files) {
    const x = AUSNAHMEN[f];
    if (x) console.log(`${x.teile ? "teil" : "aus "}           ${f}: ${x.grund}`);
    for (const args of !x ? [[]] : (x.teile || []).map((t) => [t])) { n++; if (await run(f, args)) red++; }
  }
  console.log(`${n} Laeufe, ${red} rot, ${Math.round((Date.now() - t0) / 1000)} s`);
  process.exit(red || !n ? 1 : 0);
})();
