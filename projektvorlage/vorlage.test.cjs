#!/usr/bin/env node
// Kaputter Code in einem frisch angelegten Projekt muss dessen Testbefehl rot machen.
// Lauf: node projektvorlage/vorlage.test.cjs
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BASE = process.env.TMPDIR || path.join(os.homedir(), ".cache", "nord-tmp");
fs.mkdirSync(BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(BASE, "vorlage-"));
const NEW_PROJECT = path.join(__dirname, "..", "bin", "new-project");
let failed = 0;
const skipped = [];

function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n     ${detail.trim().split("\n").slice(-6).join("\n     ")}`}`);
}
function run(cwd, cmd, env = {}) {
  const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { rc: r.status, out: (r.stdout || "") + (r.stderr || "") };
}
const has = (cmd) => run(TMP, cmd).rc === 0;

let n = 0;
function project(sprache) {
  const root = path.join(TMP, `p${++n}`);
  fs.mkdirSync(root);
  const r = run(root, `bash '${NEW_PROJECT}' probe ${sprache}`, { PROJECTS_DIR: root });
  if (r.rc !== 0) throw new Error(`new-project ${sprache}: ${r.out}`);
  return path.join(root, "001_probe");
}
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

// Ohne Projektordner endete das Skript stumm mit Exit 2.
{
  const root = path.join(TMP, "gibt", "es", "nicht");
  const r = run(TMP, `bash '${NEW_PROJECT}' probe python`, { PROJECTS_DIR: root });
  check("new-project: ein fehlender Projektordner wird angelegt", r.rc === 0 && fs.existsSync(path.join(root, "001_probe", "pyproject.toml")), `rc=${r.rc} ${r.out || "(keine Ausgabe)"}`);
}

// TypeScript: ein Node ohne TypeScript darf nie "0 Tests, gruen" melden.
{
  const dir = project("typescript");
  const kannTs = Boolean(process.features.typescript);
  const env = { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` };
  if (process.execArgv.includes("--experimental-strip-types")) env.NODE_OPTIONS = "--experimental-strip-types";
  const heil = run(dir, "npm test", env);
  if (kannTs) {
    check("typescript: heile Vorlage ist gruen und zaehlt Tests", heil.rc === 0 && /[#ℹ] pass [1-9]/u.test(heil.out), heil.out);
  } else {
    check("typescript: Node ohne TypeScript macht die heile Vorlage rot, mit Grund", heil.rc !== 0 && /22\.18/.test(heil.out), heil.out);
    skipped.push(`typescript mit ${process.version}: heile Vorlage gruen (dieser Node fuehrt kein TypeScript aus)`);
  }
  write(dir, "atoms/_template/example/main.ts", "{{{ kaputt\n");
  const kaputt = run(dir, "npm test", env);
  check("typescript: kaputte main.ts ist rot", kaputt.rc !== 0, kaputt.out);
  check("typescript: die Anleitung nennt `npm test`", read(dir, "CLAUDE.md").includes("`npm test`"));
}

// Python: die Kopie testet sich selbst, nicht die Vorlage.
if (has("command -v pytest")) {
  const dir = project("python");
  check("python: die Anleitung legt die Kategorie an", read(dir, "CLAUDE.md").includes("mkdir -p atoms/<kategorie>"));
  const kopie = run(dir, "mkdir -p atoms/text && cp -r atoms/_template/example atoms/text/count && cp -r features/_template features/zaehlen");
  check("python: kopieren geht", kopie.rc === 0, kopie.out);
  const heil = run(dir, "pytest -q -p no:cacheprovider");
  check("python: heile Kopien sind gruen", heil.rc === 0, heil.out);

  const atom = read(dir, "atoms/text/count/main.py");
  write(dir, "atoms/text/count/main.py", "def run(:\n");
  const a = run(dir, "pytest -q -p no:cacheprovider");
  check("python: kaputtes kopiertes Atom ist rot", a.rc !== 0, a.out);
  write(dir, "atoms/text/count/main.py", atom);

  const models = read(dir, "features/zaehlen/models.py");
  write(dir, "features/zaehlen/models.py", "class (:\n");
  const f = run(dir, "pytest -q -p no:cacheprovider");
  check("python: kaputtes kopiertes Feature ist rot", f.rc !== 0, f.out);
  write(dir, "features/zaehlen/models.py", models);

  write(dir, "commands/cli_test.py", "def test_cli():\n    assert False\n");
  const c = run(dir, "pytest -q -p no:cacheprovider");
  check("python: ein roter Test unter commands/ ist rot", c.rc !== 0, c.out);
} else {
  skipped.push("python: pytest fehlt");
}

// Rust: die Schritte der Anleitung bauen das neue Atom wirklich ein.
{
  const dir = project("rust");
  const doc = read(dir, "CLAUDE.md");
  check("rust: die Anleitung legt den Ordner an", doc.includes("mkdir -p src/atoms/<kategorie>"));
  check("rust: die Anleitung nennt `pub mod <kategorie>;` in src/atoms.rs",
    /`pub mod <kategorie>;`\s+in\s+`src\/atoms\.rs`/.test(doc));
  if (has("command -v cargo")) {
    const schritte = run(dir, [
      "mkdir -p src/atoms/text",
      "cp src/atoms/vorlage/example.rs src/atoms/text/count.rs",
      "echo 'pub mod count;' >> src/atoms/text.rs",
      "echo 'pub mod text;' >> src/atoms.rs",
    ].join(" && "));
    check("rust: die Schritte gehen", schritte.rc === 0, schritte.out);
    const env = { CARGO_TARGET_DIR: path.join(TMP, "cargo-target"), CARGO_NET_OFFLINE: "true" };
    const heil = run(dir, "cargo test", env);
    check("rust: heiles neues Atom ist gruen und wird getestet", heil.rc === 0 && heil.out.includes("atoms::text::count::"), heil.out);
    write(dir, "src/atoms/text/count.rs", "fn (\n");
    const kaputt = run(dir, "cargo test", env);
    check("rust: kaputtes neues Atom ist rot", kaputt.rc !== 0, kaputt.out);
  } else {
    skipped.push("rust: cargo fehlt, der Lauf nach Anleitung");
  }
}

console.log(skipped.map((s) => `NICHT GEPRUEFT: ${s}`).join("\n"));
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `${failed} FAIL` : skipped.length ? `gruen, aber ${skipped.length} Teil(e) NICHT GEPRUEFT` : "alles gruen");
process.exit(failed ? 1 : 0);
