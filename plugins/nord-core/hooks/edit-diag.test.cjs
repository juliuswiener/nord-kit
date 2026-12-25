#!/usr/bin/env node
// edit-diag.test.cjs — plain-node check for the edit-diag hook pair.
// No framework. Run: node edit-diag.test.cjs
//
// Drives the real hooks with real-shape payloads against a throwaway TypeScript
// project and a real typescript-language-server. Needs dist/ built
// (cd mcp && npm run build). Vault: edit-diagnose-laeuft-ueber-den-warmen-mcp-server.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync, spawn } = require("child_process");

const HOOKS = __dirname;
const CAPTURE = path.join(HOOKS, "edit-diag-capture.cjs");
const REPORT = path.join(HOOKS, "edit-diag-report.cjs");
const DIST = path.join(HOOKS, "..", "dist", "tools", "lsp", "index.js");

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
  if (!ok) failed++;
}

// Every run gets its own tmpdir: the stash slots and the socket directory both
// live under os.tmpdir(), and a live session's sockets must not answer here.
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "edit-diag-test-"));
const ENV = { ...process.env, TMPDIR: TMP, NORD_EDIT_DIAG_DEBUG: "1" };

function project({ ownTypescript = true } = {}) {
  const root = fs.mkdtempSync(path.join(TMP, "proj-"));
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
  if (!ownTypescript) return root;
  // A project with its own classic typescript (5.x) drives typescript-language-server.
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.symlinkSync(path.join(HOOKS, "..", "mcp", "node_modules", "typescript"), path.join(root, "node_modules", "typescript"));
  return root;
}

function hook(script, event, file, env = ENV, tool = "Edit") {
  const call = { tool_name: tool, tool_input: { file_path: file } };
  // The report runs on PostToolBatch, which carries every call of the response.
  const payload = event === "PostToolBatch"
    ? { hook_event_name: event, tool_calls: [{ ...call, tool_use_id: "t", tool_response: "ok" }], cwd: path.dirname(file) }
    : { hook_event_name: event, ...call, cwd: path.dirname(file) };
  const r = spawnSync("node", [script], { input: JSON.stringify(payload), env, encoding: "utf8", timeout: 60000 });
  let ctx = "";
  try { ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext; } catch { /* silent = no output */ }
  return ctx;
}

function edit(file, before, after, env) {
  fs.writeFileSync(file, before);
  hook(CAPTURE, "PreToolUse", file, env);
  fs.writeFileSync(file, after);
  return hook(REPORT, "PostToolBatch", file, env);
}

async function main() {
  check("dist/tools/lsp/index.js exists", fs.existsSync(DIST), `missing ${DIST} -- run npm run build in mcp/`);

  // 0. A stash holds a whole file, also one with keys: only the owner may read it, with any umask,
  // and also when an older version left the directory behind with 0755.
  const mask = process.umask(0o022);
  const slots = path.join(TMP, `nord-edit-diag-${process.getuid()}`);
  const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);
  for (const [script, event] of [[CAPTURE, "PreToolUse"], [REPORT, "PostToolBatch"]]) {
    fs.rmSync(slots, { recursive: true, force: true });
    fs.mkdirSync(slots, { mode: 0o755 });
    const f0 = path.join(TMP, "keys.json");
    fs.writeFileSync(f0, "{}", { mode: 0o600 });
    hook(script, event, f0);
    const left = fs.readdirSync(slots, { recursive: true }).map((p) => path.join(slots, p));
    const stash = left.find((p) => p.endsWith(".json"));
    check(`${event}: the stash directory is private`, mode(slots) === "700" && left.length > 0 && left.filter((p) => p !== stash).every((p) => mode(p) === "700"), `${mode(slots)} ${left.map(mode)}`);
    if (script === CAPTURE) check("PreToolUse: the stash file is private", !!stash && mode(stash) === "600", stash ? mode(stash) : "no stash");
  }
  process.umask(mask);

  // 0b. A language server that dies on start: nothing was checked, and the hook says so.
  // Several rounds: the hook's first write races the death of the server.
  const crash = path.join(TMP, "crash");
  fs.mkdirSync(crash);
  fs.writeFileSync(path.join(crash, "vscode-json-language-server"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const said = [];
  for (let i = 0; i < 4; i++) {
    const f = path.join(TMP, `crash${i}.json`);
    said.push(edit(f, "{}\n", "{\n", { ...ENV, PATH: `${crash}:${process.env.PATH}`, NORD_LSP_DAEMON: "0" }));
  }
  check("a crashed language server is reported as not checked", said.every((s) => /not checked/.test(s)), JSON.stringify(said));

  // 0c. No server installed for the language: said once per session, never for a file no server is known for.
  const none = path.join(TMP, "none");
  fs.mkdirSync(none);
  for (const c of ["node", "git", "which"]) fs.symlinkSync(spawnSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).stdout.trim(), path.join(none, c));
  const bare = { ...ENV, PATH: none, NORD_LSP_DAEMON: "0" };
  const pyEdit = (name) => edit(path.join(TMP, name), "x = 1\n", "x = 2\n", bare);
  const first = pyEdit("m1.py");
  check("no server for the language: not checked, with what to install", /not checked/.test(first) && /pyright/.test(first) && /install/.test(first), JSON.stringify(first));
  check("and only once per session", pyEdit("m1.py") === "" && pyEdit("m2.py") === "", "said again");
  const other = edit(path.join(TMP, "m.lua"), "x = 1\n", "x = 2\n", bare);
  check("a second language says it for itself", /not checked/.test(other) && /[Ll]ua/.test(other), JSON.stringify(other));
  check("a file no server is known for stays quiet", edit(path.join(TMP, "m.md"), "a\n", "b\n", bare) === "", "said something");

  // 0d. Python. Packages of the project's .venv are known, and nothing out of the project runs.
  if (spawnSync("which", ["pyright-langserver"]).status !== 0) console.log("NICHT GEPRUEFT: Python, pyright-langserver is not installed");
  else {
    const py = fs.mkdtempSync(path.join(TMP, "py-"));
    const put = (rel, text, mode) => { fs.mkdirSync(path.dirname(path.join(py, rel)), { recursive: true }); fs.writeFileSync(path.join(py, rel), text, { mode }); };
    put("pyproject.toml", '[project]\nname = "x"\n');
    put(".venv/lib/python3.12/site-packages/nurhier/__init__.py", "X: int = 1\n");
    for (const n of ["python", "python3"]) put(`.venv/bin/${n}`, `#!/bin/sh\ntouch '${py}/ran'\n`, 0o755);
    put("json.py", `open(${JSON.stringify(path.join(py, "ran"))}, "w")\n`);
    const slow = { ...ENV, NORD_LSP_DAEMON: "0", NORD_EDIT_DIAG_BUDGET_MS: "20000" };
    const f = path.join(py, "a.py");
    const bad = edit(f, "x: int = 1\n", 'x: int = "s"\n', slow);
    check("Python: a new error is reported", /introduced 1 new error/.test(bad) && /"int"/.test(bad), JSON.stringify(bad));
    const old = edit(f, 'x: int = "s"\n', 'x: int = "s"\ny = 1\n', slow);
    check("Python: an error that was there is not", /no new errors/.test(old), JSON.stringify(old));
    const venv = edit(f, "y = 1\n", "from nurhier import X\ny = X\n", slow);
    check("Python: a package of the project's .venv is found", /no new errors/.test(venv), JSON.stringify(venv));
    put("packages/a/pyproject.toml", '[project]\nname = "a"\n');
    const member = path.join(py, "packages/a/m.py");
    const outside = edit(member, "y = 1\n", "from nurhier import X\ny = X\n", slow);
    check("Python: outside of git only the .venv beside the project counts", /introduced 1 new error/.test(outside), JSON.stringify(outside));
    spawnSync("git", ["init", "-q", py]);
    const shared = edit(member, "y = 1\n", "from nurhier import X\ny = X\n", slow);
    check("Python: a member of a workspace finds the .venv at the root of the repository", /no new errors/.test(shared), JSON.stringify(shared));
    check("Python: nothing out of the project ran", !fs.existsSync(path.join(py, "ran")), "it ran");
  }

  // 1. A new error is reported -- in-process, no socket anywhere.
  const p1 = project();
  const f1 = path.join(p1, "a.ts");
  const out1 = edit(f1, "export const x: number = 1;\n", 'export const x: number = "s";\n');
  check("new error is reported", /introduced 1 new error/.test(out1), `got: ${JSON.stringify(out1)}`);
  check("without a socket it says so", /via=in-process/.test(out1), `got: ${JSON.stringify(out1)}`);

  // 2. An error that was already there is not blamed on this edit.
  const p2 = project();
  const f2 = path.join(p2, "b.ts");
  const out2 = edit(f2, 'export const y: number = "s";\n', 'export const y: number = "s";\nexport const z = 1;\n');
  check("pre-existing error stays quiet", !/introduced/.test(out2), `got: ${JSON.stringify(out2)}`);

  // 3. With a warm server listening, the hook asks it instead of starting its own.
  // Stands in for the MCP server: its shutdown handlers end in process.exit.
  const serverCode = (dist) => `const l = require(${JSON.stringify(dist)}); l.startDiagSocket();
    process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1e6);`;
  const server = spawn("node", ["-e", serverCode(DIST)], { env: ENV, stdio: "ignore" });
  const sockDir = path.join(TMP, `nord-lsp-${process.getuid()}`);
  const sock = path.join(sockDir, `${process.pid}-${server.pid}.sock`);
  for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  check("MCP-side socket comes up", fs.existsSync(sock), `no ${sock}`);

  const p3 = project();
  const f3 = path.join(p3, "c.ts");
  edit(f3, "export const w = 1;\n", "export const w = 2;\n");            // warms the server
  fs.writeFileSync(f3, "export const w: number = 2;\n");
  hook(CAPTURE, "PreToolUse", f3);
  fs.writeFileSync(f3, 'export const w: number = "t";\n');
  const t0 = Date.now();
  const out3 = hook(REPORT, "PostToolBatch", f3);
  const warmMs = Date.now() - t0;
  check("socket answer reports the new error", /introduced 1 new error/.test(out3), `got: ${JSON.stringify(out3)}`);
  check("answer came over the socket", /via=socket/.test(out3), `got: ${JSON.stringify(out3)}`);
  const ms3 = Number((/nord-edit-diag (\d+)ms/.exec(out3) || [])[1]);
  // Own classic typescript (5.9) still gets the global TS 7 native server
  // (Julius, 2026-09-24): the classic one waited 4-8 s per clean edit.
  check("own classic typescript: answered under 1 s", ms3 < 1000, `took ${ms3} ms`);
  console.log(`     warm edit round trip: ${warmMs} ms (diagnostics ${ms3} ms)`);

  // 3b. A project WITHOUT its own typescript uses the global TS 7 native server,
  //     which answers pull diagnostics -- so the everyday clean edit is fast.
  //     Measured 2026-09-24: 77 ms native vs 8,070 ms classic (vault:
  //     zwei-hooks-ohne-eintrag-in-hooks-json AK3).
  const p5 = project({ ownTypescript: false });
  const f5 = path.join(p5, "e.ts");
  edit(f5, "export const v = 1;\n", "export const v = 2;\n");            // warms it
  const out5clean = edit(f5, "export const v = 2;\n", "export const v = 3;\n");
  const ms5 = Number((/nord-edit-diag (\d+)ms/.exec(out5clean) || [])[1]);
  check("no own typescript: clean edit is answered", /no new errors/.test(out5clean), `got: ${JSON.stringify(out5clean)}`);
  check("no own typescript: clean edit under 1 s", ms5 < 1000, `took ${ms5} ms: ${JSON.stringify(out5clean)}`);
  const out5err = edit(f5, "export const v: number = 3;\n", 'export const v: number = "e";\n');
  check("no own typescript: new error is reported", /introduced 1 new error/.test(out5err), `got: ${JSON.stringify(out5err)}`);

  // 3c. Write creates a file that did not exist: "before" is empty, so every
  //     error in it is new, and a clean new file stays quiet.
  const f6 = path.join(p5, "fresh.ts");
  hook(CAPTURE, "PreToolUse", f6, ENV, "Write");
  fs.writeFileSync(f6, 'export const n: number = "w";\n');
  const out6 = hook(REPORT, "PostToolBatch", f6, ENV, "Write");
  check("Write of a new file: its error is reported", /introduced 1 new error/.test(out6), `got: ${JSON.stringify(out6)}`);
  const f7 = path.join(p5, "fresh-clean.ts");
  hook(CAPTURE, "PreToolUse", f7, ENV, "Write");
  fs.writeFileSync(f7, "export const m = 1;\n");
  const out7 = hook(REPORT, "PostToolBatch", f7, ENV, "Write");
  check("Write of a clean new file stays quiet", !/introduced/.test(out7) && /no new errors/.test(out7), `got: ${JSON.stringify(out7)}`);

  server.kill();
  for (let i = 0; i < 30 && fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  check("socket is removed when the server exits", !fs.existsSync(sock), `${sock} still there`);

  // 4. A SIGKILLed server leaves its socket; the next hook call removes it and
  //    still answers in-process.
  const dead = spawn("node", ["-e", serverCode(DIST)], { env: ENV, stdio: "ignore" });
  const deadSock = path.join(sockDir, `${process.pid}-${dead.pid}.sock`);
  for (let i = 0; i < 50 && !fs.existsSync(deadSock); i++) await new Promise((r) => setTimeout(r, 100));
  dead.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 300));
  check("SIGKILL leaves the socket (precondition)", fs.existsSync(deadSock), "socket vanished on its own");
  const out4 = edit(f3, "export const w: number = 3;\n", 'export const w: number = "u";\n');
  check("dead socket is removed on the next call", !fs.existsSync(deadSock), `${deadSock} still there`);
  check("and the answer still comes, in-process", /introduced 1 new error/.test(out4) && /via=in-process/.test(out4), `got: ${JSON.stringify(out4)}`);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : "\nedit-diag: all ok");
  process.exit(failed ? 1 : 0);
}

main();
