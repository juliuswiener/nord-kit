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
// python loads this at start: no name is looked up in the network
fs.mkdirSync(path.join(TMP, "py"));
fs.writeFileSync(path.join(TMP, "py", "sitecustomize.py"), `
import socket
real, NAMES = socket.getaddrinfo, {"site.example": "93.184.215.14", "x": "93.184.215.14", "router.example": "192.168.1.1"}
socket.getaddrinfo = lambda host, *a, **k: real(NAMES.get(host, host), *a, **{**k, "flags": socket.AI_NUMERICHOST})
`);
// Like mineru 3.x: <out>/<name of the input>/auto/<name>.md. WRITES=0: it ends well and wrote nothing.
stub("mineru-venv/bin/mineru", `while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift;; esac; shift; done
[ "$WRITES" = 0 ] || { mkdir -p "$out/report/auto"; echo '# r' > "$out/report/auto/report.md"; }; exit "$ENDS"`);
// Like pixelshot 0.4.0: <out>/<name of the input>.png.tiles/tile_NNNN.jpg beside a manifest, the folders on stdout.
const shot = `while [ $# -gt 0 ]; do case "$1" in -o|--output) out=$2; shift;; esac; shift; done
dir="$out/site.example.png.tiles"; mkdir -p "$dir"; echo '{}' > "$dir/tiles.json"
[ "$DRAW" = 0 ] || for i in $(seq 0 $((DRAW - 1))); do echo jpg > "$dir/tile_000$i.jpg"; done
echo "$dir"; exit "$ENDS"`;
stub("pixel-venv/bin/pixelshot", shot);
stub("../only-pixel/pixel-venv/bin/pixelshot", shot);
const python = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
for (const t of ["tools", "only-pixel"]) fs.symlinkSync(python, path.join(TMP, t, "pixel-venv/bin/python"));
fs.writeFileSync(path.join(work, "report.pdf"), "%PDF");

const NW = path.join(__dirname, "nw");
const run = (cmd, args, more = {}) => {
  fs.writeFileSync(log, "");
  const r = spawnSync(cmd, args, { cwd: work, encoding: "utf8", env: { ...process.env, NORD_WEB_TOOLS: tools, PYTHONPATH: path.join(TMP, "py"), PYTHONDONTWRITEBYTECODE: "1", DRAW: "2", ENDS: "0", WRITES: "1", ...more } });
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
check("a tile is at most 1568 px high, so that its text stays readable", height > 0 && height <= 1568, one.called);
const dpi = Number((/--dpi (\d+)/.exec(one.called) || [])[1]); // --tile-height does not apply to a PDF: there one page is one tile
check("so is an A4 page of a PDF (842 pt)", dpi > 100 && Math.ceil((842 / 72) * dpi) <= 1568, one.called);
const here = pixel(["report.pdf"]);
check("without a folder the tiles go below ./pixel-tiles", here.code === 0 && here.printed.length === 2 && here.printed.every((f) => f.startsWith("./pixel-tiles/")), here);
const none = pixel(["https://site.example"], { DRAW: "0" });
check("no tile is a failure with a message, not silence", none.code === 1 && none.printed.length === 0 && /no tiles/.test(none.err), none);
const broken = pixel(["https://site.example"], { ENDS: "1" });
check("a failed render prints no tiles", broken.code === 1 && broken.printed.length === 0, broken);

for (const url of ["http://192.168.1.1/", "HTTP://127.0.0.1:8080/x", "http://router.example/", "http:127.0.0.1/", "192.168.1.1", "file:///etc/hostname"]) {
  const inside = pixel([url]);
  check(`pixel refuses an address inside and draws nothing: ${url}`, inside.code === 2 && inside.called === "" && inside.printed.length === 0 && /scrape-refused|only http/.test(inside.err), inside);
}
const allowed = pixel(["--allow-local", "http://192.168.1.1/", "my tiles"]), after_ = pixel(["http://192.168.1.1/", "my tiles", "--allow-local"]);
check("pixel --allow-local draws it, wherever the option stands", [allowed, after_].every((r) => r.code === 0 && there(r) && r.printed.every((f) => f.startsWith("my tiles/")) && !/allow-local/.test(r.called)), { allowed, after_ });
const lost = pixel(["https://nowhere.example/"]);
check("pixel: a name that does not resolve is a failure, nothing is drawn", lost.code === 1 && lost.called === "", lost);
const bare = run("bash", [NW, "pixel", "http://192.168.1.1/"], { NORD_WEB_TOOLS: path.join(TMP, "only-pixel") });
check("pixel checks without the scrape-venv too", bare.code === 2 && /scrape-refused/.test(bare.err), bare);

// ---- doc ----
const doc = (args, more) => run("bash", [NW, "doc", ...args], more);
const stale = path.join(work, "my docs", "report", "auto", "report.md");
fs.mkdirSync(path.dirname(stale), { recursive: true });
fs.writeFileSync(stale, "old");
const mds = (r) => r.printed.length === 1 && fs.existsSync(path.join(work, r.printed[0], "report/auto/report.md"));
const d1 = doc(["report.pdf", "my docs"]), d2 = doc(["report.pdf", "my docs"]);
check("doc prints a folder of its own per call, below the one it was given, with the markdown in it",
  d1.code === 0 && d2.code === 0 && mds(d1) && mds(d2) && d1.printed[0] !== d2.printed[0] && d1.printed[0].startsWith("my docs/") && fs.readFileSync(stale, "utf8") === "old", { d1, d2 });
const nothing = doc(["report.pdf", "my docs"], { WRITES: "0" });
check("doc: no markdown is a failure with a message, also when an earlier run left some", nothing.code === 1 && nothing.printed.length === 0 && /no markdown/.test(nothing.err), nothing);
const ended = doc(["report.pdf"], { ENDS: "3" });
check("doc: a failed run of mineru is a failure", ended.code !== 0 && ended.printed.length === 0, ended);
check("doc: options after the folder reach mineru", / -b pipeline$/.test(doc(["report.pdf", "out", "-b", "pipeline"]).called), doc(["report.pdf", "out", "-b", "pipeline"]).called);

// ---- the commands in the skill texts, filled in the way Claude Code does it: the path in braces, before the shell sees it ----
const ROOT = path.resolve(__dirname, "..");
// What a page of a stranger may hold in a link: the shell must hand it on whole and run none of it.
const URL_ = `https://x/?a=1&b=$(touch ${path.join(TMP, "ran")});c=2`, FILE = "a $(b)&c.pdf";
const values = { url: URL_, "url|pdf": URL_, "url|pdf|html": URL_, "file.pdf": FILE, outdir: "my out" };
const reaches = { "web-scrape": (c) => /^python \S*scrape\.py /.test(c) && c.includes(` ${URL_}`), "pdf-extract": (c) => c.startsWith(`mineru -p ${FILE} -o `), "visual-read": (c) => /^pixelshot /.test(c) && c.endsWith(` ${URL_}`) };
for (const [skill, tool] of Object.entries(reaches)) {
  const text = fs.readFileSync(path.join(ROOT, "skills", skill, "SKILL.md"), "utf8");
  const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].split("\n")).filter((l) => /\bnw\b/.test(l));
  const ran = commands.map((c) => ({ c, ...run("bash", ["-c", c.split("${CLAUDE_PLUGIN_ROOT}").join(ROOT).replace(/<([^<>]+)>/g, (m, k) => values[k] || m)],
    { CLAUDE_PLUGIN_ROOT: path.join(ROOT, "..", "nord-core") }) })); // a worker of orch has the variable, and it names nord-core
  const lost = ran.filter((r) => r.code !== 0 || !tool(r.called));
  check(`${skill}: each of its ${commands.length} commands hands the address or the file whole to the tool`, commands.length > 0 && lost.length === 0 && !fs.existsSync(path.join(TMP, "ran")), lost.map((r) => [r.c, r.code, r.err.slice(0, 120), r.called]));
  check(`${skill}: says what to do with a quote in the address or the name`, /`'`[^.]*refuse/.test(text.replace(/\s+/g, " ")));
  if (skill !== "web-scrape") continue;
  const known = spawnSync("python3", [path.join(__dirname, "scrape.py"), "--help"], { encoding: "utf8" }).stdout;
  const unknown = [...new Set(commands.join("\n").match(/--[a-z-]+/g))].filter((o) => !known.includes(o));
  check("web-scrape: scrape.py knows every option that the text names", unknown.length === 0 && known.includes("--stealth"), unknown);
}

console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
