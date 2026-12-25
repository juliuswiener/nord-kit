#!/usr/bin/env node
// nw: `pixel` prints readable tiles of this call only, and every command in the skill texts reaches its tool.
// Run: node nw.test.cjs   (no network, no browser: the programs in the venvs are stubs)
// ponytail: shows how nw calls pixelshot and mineru, not what they draw. That needs a real setup (README).
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "nw-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const tools = path.join(TMP, "tools"), work = path.join(TMP, "work"), log = path.join(TMP, "calls.log");
fs.mkdirSync(work);
const stub = (rel, body) => {
  fs.mkdirSync(path.dirname(path.join(tools, rel)), { recursive: true });
  fs.writeFileSync(path.join(tools, rel), `#!/usr/bin/env bash\necho "${path.basename(rel)} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
};
stub("scrape-venv/bin/python", "echo '# page'");
stub("mineru-venv/bin/mineru", "");
// Like pixelshot 0.4.0: <out>/<name of the input>.png.tiles/tile_NNNN.jpg beside a manifest, the folders on stdout.
stub("pixel-venv/bin/pixelshot", `while [ $# -gt 0 ]; do case "$1" in -o|--output) out=$2; shift;; esac; shift; done
dir="$out/site.example.png.tiles"; mkdir -p "$dir"; echo '{}' > "$dir/tiles.json"
[ "$DRAW" = 0 ] || for i in $(seq 0 $((DRAW - 1))); do echo jpg > "$dir/tile_000$i.jpg"; done
echo "$dir"; exit "$ENDS"`);

const NW = path.join(__dirname, "nw");
const run = (cmd, args, more = {}) => {
  fs.writeFileSync(log, "");
  const r = spawnSync(cmd, args, { cwd: work, encoding: "utf8", env: { ...process.env, NORD_WEB_TOOLS: tools, DRAW: "2", ENDS: "0", ...more } });
  return { code: r.status, err: r.stderr.trim(), printed: r.stdout.split("\n").filter(Boolean), called: fs.readFileSync(log, "utf8").trim() };
};
const pixel = (args, more) => run("bash", [NW, "pixel", ...args], more);
let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`);
}

// ---- pixel ----
const old = path.join(work, "my tiles", "site.example.png.tiles", "tile_0007.jpg");
fs.mkdirSync(path.dirname(old), { recursive: true });
fs.writeFileSync(old, "old");
const one = pixel(["https://site.example", "my tiles"]);
const there = (r) => r.printed.length === 2 && r.printed.every((f) => fs.existsSync(path.join(work, f)) && /tile_000[01]\.jpg$/.test(f));
check("pixel prints the tiles it drew, below the folder it was given", one.code === 0 && there(one) && one.printed.every((f) => f.startsWith("my tiles/")), one);
check("a tile of an earlier page is not printed, and it is still there", !one.printed.some((f) => /tile_0007/.test(f)) && fs.existsSync(old), one);
const two = pixel(["https://site.example", "my tiles"], { DRAW: "1" });
check("a second, shorter page gets a folder of its own", two.code === 0 && two.printed.length === 1 && !one.printed.includes(two.printed[0]) && there(one), { one, two });
const height = Number((/--tile-height (\d+)/.exec(one.called) || [])[1]);
check("a tile is at most 1568 px high, so that Claude does not shrink it", height > 0 && height <= 1568, one.called);
const dpi = Number((/--dpi (\d+)/.exec(one.called) || [])[1]); // --tile-height does not apply to a PDF: there one page is one tile
check("so is an A4 page of a PDF (297 mm)", dpi > 100 && Math.ceil((297 / 25.4) * dpi) <= 1568, one.called);
const here = pixel(["report.pdf"]);
check("without a folder the tiles go below ./pixel-tiles", here.code === 0 && here.printed.length === 2 && here.printed.every((f) => f.startsWith("./pixel-tiles/")), here);
const none = pixel(["https://site.example"], { DRAW: "0" });
check("no tile is a failure with a message, not silence", none.code === 1 && none.printed.length === 0 && /no tiles/.test(none.err), none);
const broken = pixel(["https://site.example"], { ENDS: "1" });
check("a failed render prints no tiles", broken.code === 1 && broken.printed.length === 0, broken);

// ---- the commands in the skill texts, filled in the way Claude Code does it: the path in braces, before the shell sees it ----
const ROOT = path.resolve(__dirname, "..");
const values = { url: "https://site.example/", "url|pdf": "https://site.example/", "url|pdf|html": "https://site.example/", "file.pdf": "a.pdf", outdir: "out" };
const reaches = { "web-scrape": /^python \S*scrape\.py https/, "pdf-extract": /^mineru -p a\.pdf -o /, "visual-read": /^pixelshot .*https:/ };
for (const [skill, tool] of Object.entries(reaches)) {
  const text = fs.readFileSync(path.join(ROOT, "skills", skill, "SKILL.md"), "utf8");
  const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].split("\n")).filter((l) => /\bnw\b/.test(l));
  const ran = commands.map((c) => ({ c, ...run("bash", ["-c", c.split("${CLAUDE_PLUGIN_ROOT}").join(ROOT).replace(/<([^<>]+)>/g, (m, k) => values[k] || m)],
    { CLAUDE_PLUGIN_ROOT: path.join(ROOT, "..", "nord-core") }) })); // a worker of orch has the variable, and it names nord-core
  const lost = ran.filter((r) => r.code !== 0 || !tool.test(r.called));
  check(`${skill}: each of its ${commands.length} commands reaches the tool`, commands.length > 0 && lost.length === 0, lost.map((r) => [r.c, r.code, r.err.slice(0, 120), r.called]));
  if (skill !== "web-scrape") continue;
  const known = spawnSync("python3", [path.join(__dirname, "scrape.py"), "--help"], { encoding: "utf8" }).stdout;
  const unknown = [...new Set(commands.join("\n").match(/--[a-z-]+/g))].filter((o) => !known.includes(o));
  check("web-scrape: scrape.py knows every option that the text names", unknown.length === 0 && known.includes("--stealth"), unknown);
}

console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
