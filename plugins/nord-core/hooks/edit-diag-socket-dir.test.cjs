#!/usr/bin/env node
// edit-diag-socket-dir.test.cjs — the edit-diag hook hands a file only to its own user's server.
// No framework. Run: node edit-diag-socket-dir.test.cjs
//
// The socket directory has a predictable name in a world-writable /tmp. Whoever creates it first could
// put a socket there and be sent the whole text of every edited file. So a directory of another account,
// one that others may write to, or a link is used by neither side: the server puts no socket there, the
// hook sends nothing and says "not checked". Needs dist/ built (cd mcp && npm run build).

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, spawnSync } = require("child_process");

const DIST = path.join(__dirname, "..", "dist", "tools", "lsp", "index.js");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "d-"));   // short: a socket path holds 107 bytes
let n = 0;
const root = () => { const dir = path.join(TMP, String(++n)); fs.mkdirSync(dir); return dir; };
const UID = process.getuid();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
  if (!ok) failed++;
}

// The hook asks only for a language whose server is installed; this one is never started.
const bin = path.join(TMP, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "vscode-json-language-server"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
// Nobody can create a directory of another account here, so the other way round: these processes
// believe to be another account, and the directory belongs to the real one.
const other = path.join(TMP, "other-uid.cjs");
fs.writeFileSync(other, `process.getuid = () => ${UID + 1};\n`);

// A listener named like the server of this session; it writes down what it is sent.
const LISTENER = `const [, sock, got] = process.argv;
  require("net").createServer((c) => { let b = ""; c.setEncoding("utf8"); c.on("data", (d) => { b += d; if (!b.includes("\\n")) return;
    require("fs").appendFileSync(got, b); c.end(JSON.stringify({ before: [], after: [], answered: true, indexState: "unknown" }) + "\\n"); }); }).listen(sock);`;

async function until(ok) { for (let i = 0; i < 50 && !ok(); i++) await sleep(100); return ok(); }

/** One temp root whose socket directory `make` creates; returns what the hook said and what a listener there got. */
async function hookAgainst(name, make, { uid = UID } = {}) {
  const tmp = root();
  const dir = path.join(tmp, `nord-lsp-${uid}`);
  make(dir);
  const env = { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}`, NORD_EDIT_DIAG_DEBUG: "1" };
  if (uid !== UID) env.NODE_OPTIONS = `--require ${other}`;
  const got = path.join(tmp, "got.txt");
  const sock = path.join(dir, `${process.pid}-${process.pid}.sock`);
  const listener = spawn("node", ["-e", LISTENER, sock, got], { stdio: "ignore" });
  if (!await until(() => fs.existsSync(sock))) throw new Error(`${name}: the listener did not come up at ${sock}`);

  const file = path.join(tmp, "a.json");
  const hook = (script, payload) => {
    const r = spawnSync("node", [path.join(__dirname, script)], { input: JSON.stringify({ cwd: tmp, ...payload }), env, encoding: "utf8", timeout: 60000 });
    try { return JSON.parse(r.stdout).hookSpecificOutput.additionalContext; } catch { return ""; }
  };
  const call = { tool_name: "Edit", tool_input: { file_path: file } };
  fs.writeFileSync(file, "{}\n");
  hook("edit-diag-capture.cjs", { hook_event_name: "PreToolUse", ...call });
  fs.writeFileSync(file, '{"secret":1}\n');
  const said = hook("edit-diag-report.cjs", { hook_event_name: "PostToolBatch", tool_calls: [{ ...call, tool_use_id: "t", tool_response: "ok" }] });
  listener.kill("SIGKILL");
  fs.chmodSync(dir, 0o700);   // so that the cleanup can read it
  return { said, got: fs.existsSync(got) ? fs.readFileSync(got, "utf8") : "" };
}

/** Whether a server started with this socket directory puts a socket into it. */
async function serverListens(make, { uid = UID } = {}) {
  const tmp = root();
  const dir = path.join(tmp, `nord-lsp-${uid}`);
  make(dir);
  const env = { ...process.env, TMPDIR: tmp };
  if (uid !== UID) env.NODE_OPTIONS = `--require ${other}`;
  const up = path.join(tmp, "up");
  const server = spawn("node", ["-e", `require(${JSON.stringify(DIST)}).startDiagSocket(); setTimeout(() => require("fs").writeFileSync(${JSON.stringify(up)}, ""), 300); setInterval(() => {}, 1e6);`], { env, stdio: "ignore" });
  await until(() => fs.existsSync(up));
  if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
  const listens = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".sock"));
  server.kill("SIGKILL");
  return listens;
}

const own = (dir) => fs.mkdirSync(dir, { mode: 0o700 });
const open = (mode) => (dir) => { fs.mkdirSync(dir); fs.chmodSync(dir, mode); };
const link = (dir) => { fs.mkdirSync(dir + "-real", { mode: 0o700 }); fs.symlinkSync(dir + "-real", dir); };

async function main() {
  const control = await hookAgainst("own", own);
  check("control: in the own directory the hook asks the listener", control.got.includes("secret") && /via=socket/.test(control.said), JSON.stringify(control));
  check("control: the server puts its socket into the own directory", await serverListens(own));
  check("control: the server creates the directory when there is none", await serverListens(() => {}));

  for (const [name, make, opt] of [
    ["writable for everyone", open(0o777)],
    ["writable for the group", open(0o770)],
    ["writable for everyone, readable for nobody", open(0o333)],
    ["of another account", own, { uid: UID + 1 }],
    ["behind a link", link],
  ]) {
    const { said, got } = await hookAgainst(name, make, opt);
    check(`directory ${name}: the hook sends nothing`, got === "", `sent: ${got.slice(0, 200)}`);
    check(`directory ${name}: the hook says not checked, and why`, /not checked/.test(said) && said.includes("nord-lsp-"), JSON.stringify(said));
    check(`directory ${name}: the server puts no socket there`, !await serverListens(make, opt), "a socket is there");
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : "\nedit-diag-socket-dir: all ok");
  process.exit(failed ? 1 : 0);
}

main();
