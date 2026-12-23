// The LSP tools must never report "clean" (or a position) for a state they did not check.
// Run: node lsp-diagnostics-truth.test.mjs [--bundle <file>]   (needs tsc 7 on PATH)
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const DIST = join(dirname(BUNDLE), '..', 'dist', 'tools', 'lsp', 'index.js');
const dir = mkdtempSync(join(tmpdir(), 'lsp-truth-'));

function write(file, text) {
  const path = join(dir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}
function project(name, files) {
  write(`${name}/tsconfig.json`, '{"compilerOptions":{"strict":true,"noEmit":true}}');
  execFileSync('git', ['init', '-q', join(dir, name)]);
  for (const [file, text] of Object.entries(files)) write(`${name}/${file}`, text);
  return join(dir, name);
}

function server(env = {}) {
  const p = spawn('node', [BUNDLE], { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '', id = 0;
  const waiting = new Map();
  p.stdin.on('error', () => {});
  p.on('exit', () => { for (const r of waiting.values()) r('MCP SERVER DIED'); waiting.clear(); });
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let m; try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
      const r = waiting.get(m.id);
      if (r) { waiting.delete(m.id); r(m.result?.content ? (m.result.isError ? '[isError] ' : '') + m.result.content.map((c) => c.text).join('') : JSON.stringify(m.error ?? m.result)); }
    }
  });
  const request = (method, params) => new Promise((r) => { waiting.set(++id, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const ready = request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    .then(() => p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'));
  return { call: async (name, args) => { await ready; return request('tools/call', { name, arguments: args }); }, stop: () => p.kill() };
}

let cases = 0, red = 0;
function check(name, ok, got) {
  cases++;
  if (!ok) { red++; console.log(`RED ${name}: ${String(got).replace(/\s+/g, ' ').slice(0, 260)}`); }
}

// --- AK1: a file that changes outside the tools is read again -------------------------------
{
  const s = server();
  const p = project('ak1', { 'a.ts': 'export const x: number = 1;\n' });
  const a = join(p, 'a.ts');
  let t = await s.call('lsp_diagnostics', { file: a });
  check('1a open file, clean (control)', /No diagnostics/.test(t), t);
  write('ak1/a.ts', 'export const x: number = "a";\n');
  t = await s.call('lsp_diagnostics', { file: a });
  check('1b the same file changed on disk shows the error', /2322/.test(t), t);

  write('ak1/a.ts', 'import { val } from "./b";\nexport const x: number = val;\n');
  write('ak1/b.ts', 'export const val: number = 1;\n');
  t = await s.call('lsp_diagnostics', { file: a });
  check('1c importer is clean (control)', /No diagnostics/.test(t), t);
  write('ak1/b.ts', 'export const val: string = "s";\n');
  t = await s.call('lsp_diagnostics', { file: a });
  check('1d a dependency nobody opened changed on disk', /2322/.test(t), t);
  rmSync(join(p, 'b.ts'));
  t = await s.call('lsp_diagnostics', { file: a });
  check('1e a deleted dependency is missing', /2307/.test(t), t);
  write('ak1/b.ts', 'export const val: number = 2;\n');
  t = await s.call('lsp_diagnostics', { file: a });
  check('1f a created dependency is found', /No diagnostics/.test(t), t);

  const r = write('ak1/r.ts', 'export const v = 1;\nexport const w = v;\n');
  const d = write('ak1/d.ts', 'import { v } from "./r";\nexport const q = v;\n');
  t = await s.call('lsp_find_references', { file: r, line: 1, character: 13 });
  check('1g references (control)', /Found 4 reference/.test(t), t);
  write('ak1/r.ts', '// moved\n// moved\nexport const v = 1;\nexport const w = v;\nexport const z = v;\n');
  t = await s.call('lsp_find_references', { file: r, line: 3, character: 13 });
  check('1h references see the new text', /Found 5 reference/.test(t), t);
  t = await s.call('lsp_goto_definition', { file: d, line: 2, character: 17 });
  check('1i definition is on its new line', /r\.ts:3:/.test(t), t);
  t = await s.call('lsp_rename', { file: r, line: 3, character: 13, newName: 'renamed' });
  check('1j rename names the new positions', /5:18-5:19/.test(t), t);
  write('ak1/d.ts', '\n\n\nimport { v } from "./r";\nexport const q = v;\n');
  t = await s.call('lsp_rename', { file: r, line: 3, character: 13, newName: 'renamed' });
  check('1k rename sees a changed file it had opened', /5:18-5:19/.test(t) && /4:10-4:11/.test(t), t);
  s.stop();
}
{
  const s = server({ NORD_LSP_WATCH_MAX_FILES: '2' });
  const p = project('cap', { 'a.ts': 'export const x = 1;\n', 'b.ts': 'export const y = 1;\n', 'c.ts': 'export const z = 1;\n' });
  let t = await s.call('lsp_diagnostics', { file: join(p, 'a.ts') });
  check('1l beyond the watch limit the answer says so', /watch limit/.test(t), t);
  s.stop();
}
// --- AK2: the tsc path never turns a failed run into "clean" ------------------------------
{
  const s = server();
  const check_ = (d) => s.call('lsp_diagnostics_directory', { directory: d });
  const clean = (t) => /check passed|All files are clean/.test(t);
  const ok = project('tsc-ok', { 'a.ts': 'export const x = 1;\n' });
  let t = await check_(ok);
  check('2a clean project passes (control)', clean(t), t);
  const types = project('tsc-types', { 'a.ts': 'export const x = 1;\n' });
  write('tsc-types/tsconfig.json', '{"compilerOptions":{"strict":true,"noEmit":true,"types":["node"]}}');
  t = await check_(types);
  check('2b an error without a file is reported', !clean(t) && /TS2688/.test(t), t);
  const two = project('tsc-two', {
    'one/tsconfig.json': '{"compilerOptions":{"composite":true,"outDir":"out","types":["node"]}}',
    'one/a.ts': 'export const x = 1;\n',
    'two/tsconfig.json': '{"compilerOptions":{"composite":true,"outDir":"out","strict":true}}',
    'two/a.ts': 'export const x: number = "a";\n',
  });
  write('tsc-two/tsconfig.json', '{"files":[],"references":[{"path":"./one"},{"path":"./two"}]}');
  t = await check_(two);
  check('2b2 and it is not lost beside an error in a file', /TS2322/.test(t) && /TS2688/.test(t), t);
  const solution = project('tsc-ref', {
    'app/tsconfig.json': '{"compilerOptions":{"composite":true,"strict":true,"outDir":"out"}}',
    'app/a.ts': 'export const x: number = "a";\n',
  });
  write('tsc-ref/tsconfig.json', '// solution file\n{"files":[],"references":[{"path":"./app"}]}');
  t = await check_(solution);
  check('2c a solution file with references is really checked', !clean(t) && /TS2322/.test(t), t);
  write('tsc-ref/app/a.ts', 'export const x: number = 1;\n');
  t = await check_(solution);
  check('2d and passes once the code is right', clean(t), t);
  s.stop();

  const bin = join(dir, 'no-tsc');
  mkdirSync(bin);
  for (const c of ['node', 'git', 'sh']) symlinkSync(execFileSync('sh', ['-c', `command -v ${c}`]).toString().trim(), join(bin, c));
  const n = server({ PATH: bin });
  write('tsc-ok/a.ts', 'export const x: number = "a";\n');
  t = await n.call('lsp_diagnostics_directory', { directory: ok });
  check('2e without tsc the answer is an error, not a pass', !clean(t) && /isError/.test(t) && /tsc/.test(t), t);
  n.stop();
}
// --- Stand-ins for servers this machine does not have (yaml, rust-analyzer) --------------
// One script, installed under the server's name. It reports every line holding "ERR".
//   yaml-language-server  push only; says nothing about a text holding SILENT. Like
//                         typescript-language-server it does not repeat a verdict on didChange,
//                         and publishes an empty list the moment a document is closed
//   rust-analyzer         pull is always empty; errors come as rustc's after didSave.
//                         A crate path holding "loading" never reports it is ready,
//                         one holding "nocheck" never starts cargo check.
const fakes = join(dir, 'fakes');
mkdirSync(fakes);
const FAKE = `#!${process.execPath}
const { basename } = require('path');
const rust = basename(process.argv[1]) === 'rust-analyzer';
require('fs').appendFileSync(${JSON.stringify(join(dir, 'fake.pids'))}, process.pid + '\\n');
let buf = Buffer.alloc(0), loading = false;
const texts = new Map();
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s); };
const errors = (uri, source) => texts.get(uri).split('\\n').flatMap((l, line) => l.includes('ERR')
  ? [{ range: { start: { line, character: 0 }, end: { line, character: 1 } }, severity: 1, source, message: source + ' says ERR' }] : []);
const publish = (uri, diagnostics) => send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } });
const said = new Map();
const changed = (uri, text) => {
  texts.set(uri, text);
  if (rust || text.includes('SILENT')) return;
  setTimeout(() => {
    const found = errors(uri, 'fake'), line = JSON.stringify(found);
    if (said.get(uri) === line) return;
    said.set(uri, line);
    publish(uri, found);
  }, 200);
};
function handle({ id, method, params }) {
  if (method === 'initialize') {
    loading = rust && params.rootUri.includes('loading');
    send({ id, result: { capabilities: rust ? { diagnosticProvider: {} } : {} } });
    if (loading) send({ method: 'experimental/serverStatus', params: { quiescent: false } });
    else if (rust) send({ method: 'experimental/serverStatus', params: { quiescent: true } });
  } else if (method === 'textDocument/didOpen') changed(params.textDocument.uri, params.textDocument.text);
  else if (method === 'textDocument/didChange') changed(params.textDocument.uri, params.contentChanges[0].text);
  else if (method === 'textDocument/didClose') { said.delete(params.textDocument.uri); if (!rust) publish(params.textDocument.uri, []); }
  else if (method === 'textDocument/diagnostic') send({ id, result: { kind: 'full', items: [] } });
  else if (method === 'textDocument/didSave' && rust && !loading && !params.textDocument.uri.includes('nocheck')) {
    const uri = params.textDocument.uri, progress = (kind) => send({ method: '$/progress', params: { token: 'rustAnalyzer/flycheck/0', value: { kind } } });
    progress('begin');
    setTimeout(() => { publish(uri, errors(uri, 'rustc')); progress('end'); }, 300);
  } else if (id !== undefined) send({ id, result: null });
}
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const head = buf.indexOf('\\r\\n\\r\\n');
    if (head < 0) return;
    const length = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, head))[1]);
    if (buf.length < head + 4 + length) return;
    const message = JSON.parse(buf.subarray(head + 4, head + 4 + length));
    buf = buf.subarray(head + 4 + length);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
`;
for (const name of ['yaml-language-server', 'rust-analyzer']) writeFileSync(join(fakes, name), FAKE, { mode: 0o755 });
const fakeEnv = { PATH: `${fakes}:${process.env.PATH}`, NORD_LSP_TIMEOUT_MS: '3000', NORD_LSP_INDEX_RETRY_BUDGET_MS: '1000' };
const killFakes = () => { for (const pid of readFileSync(join(dir, 'fake.pids'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (t) => /No (\w+ )?diagnostics/.test(t);

// --- AK3: a dead, silent or still loading server is not "clean" ----------------------------
{
  const s = server(fakeEnv);
  const p = project('push', { 'a.yaml': 'a: 1\n', 'b.yaml': 'b: ERR\n', 'c.yaml': 'c: SILENT\n' });
  const ask = (f) => s.call('lsp_diagnostics', { file: join(p, f) });
  let t = await ask('a.yaml');
  check('3a push server, clean file (control)', clean(t), t);
  t = await ask('c.yaml');
  check('3b a server that never answers: not checked', !clean(t) && /not checked/i.test(t), t);
  write('push/a.yaml', 'a: 2\n');
  t = await ask('a.yaml');
  check('3b2 changed and still clean is answered', clean(t), t);
  write('push/d.yaml', 'd: 1\n');
  t = await ask('a.yaml');
  check('3b3 unchanged while another file changed is answered', clean(t), t);
  write('push/a.yaml', 'a: ERR\n');
  t = await ask('a.yaml');
  check('3b4 the empty list of the close does not count', /fake says ERR/.test(t), t);
  write('push/a.yaml', 'a: ERR still\n');
  t = await ask('a.yaml');
  check('3b5 and the same error again is reported', /fake says ERR/.test(t), t);
  write('push/a.yaml', 'a: SILENT\n');
  t = await ask('a.yaml');
  check('3c no answer about the new text: the old verdict does not count', !clean(t) && /not checked/i.test(t), t);
  killFakes();
  await sleep(300);
  t = await ask('b.yaml');
  check('3d a server that died is replaced', /fake says ERR/.test(t), t);
  write('push/c.yaml', 'c: SILENT again\n');
  const began = Date.now();
  const waiting = ask('c.yaml');
  await sleep(1000);
  killFakes();
  t = await waiting;
  check('3e a crash during the wait ends the wait with an error', !clean(t) && /isError/.test(t) && /exited/.test(t) && Date.now() - began < 5000, `${Date.now() - began} ms ${t}`);
  s.stop();
}
{
  const s = server(fakeEnv);
  const p = project('loading', { 'Cargo.toml': '[package]\nname = "x"\n', 'src/main.rs': 'fn main() {}\n' });
  const t = await s.call('lsp_diagnostics', { file: join(p, 'src/main.rs') });
  check('3f a server still loading: not checked', !clean(t) && /not checked/i.test(t), t);
  s.stop();
}

// --- AK4: the directory check without tsconfig -------------------------------------------
{
  const s = server(fakeEnv);
  const ask = (d) => s.call('lsp_diagnostics_directory', { directory: d });
  const passed = (t) => /check passed|No diagnostics found/.test(t);
  const bare = join(dir, 'bare');
  write('bare/a.ts', 'export const x: number = "a";\n');
  write('bare/m.mts', 'export const y: number = "a";\n');
  execFileSync('git', ['init', '-q', bare]);
  let t = await s.call('lsp_diagnostics', { file: join(bare, 'a.ts') });
  check('4a single file has the error (control)', /2322/.test(t), t);
  t = await ask(bare);
  check('4b the directory check finds it too, .mts included', /2 errors/.test(t) && /a\.ts/.test(t) && /m\.mts/.test(t), t);
  write('bare/a.ts', 'export const x: number = 1;\n');
  write('bare/m.mts', 'export const y: number = 1;\n');
  t = await ask(bare);
  check('4c and passes when both are right', passed(t) && /2 files/.test(t), t);
  t = await ask(join(dir, 'gone'));
  check('4d a missing directory is an error', !passed(t) && /isError/.test(t) && /gone/.test(t), t);
  write('only-py/a.py', 'def f(:\n');
  t = await ask(join(dir, 'only-py'));
  check('4e no file checked is "nothing checked"', !passed(t) && /nothing checked/i.test(t), t);
  s.stop();

  // Without a tsc on PATH the classic push server is used; this one may stay silent.
  const bin = join(dir, 'classic');
  mkdirSync(bin);
  for (const c of ['node', 'git', 'sh', 'which']) symlinkSync(execFileSync('sh', ['-c', `command -v ${c}`]).toString().trim(), join(bin, c));
  writeFileSync(join(bin, 'typescript-language-server'), FAKE, { mode: 0o755 });
  const n = server({ PATH: bin });
  write('quiet/a.ts', '// SILENT\n');
  execFileSync('git', ['init', '-q', join(dir, 'quiet')]);
  t = await n.call('lsp_diagnostics_directory', { directory: join(dir, 'quiet') });
  check('4f a file the server never answered for is not counted as checked', !passed(t) && /incomplete|nothing checked/i.test(t) && /has not answered/.test(t), t);
  n.stop();
}
// --- AK5: rustc's errors, and the whole new name in the rename preview --------------------
{
  const s = server(fakeEnv);
  const crate = (name, main) => project(name, { 'Cargo.toml': '[package]\nname = "x"\n', 'src/main.rs': main });
  const ask = (p) => s.call('lsp_diagnostics', { file: join(p, 'src/main.rs') });
  const p = crate('rust', 'fn main() {}\n');
  let t = await ask(p);
  check('5a rust, clean after cargo check (control)', clean(t), t);
  write('rust/src/main.rs', 'fn main() { ERR }\n');
  t = await ask(p);
  check('5b what only rustc finds is reported', /rustc says ERR/.test(t), t);
  t = await ask(crate('nocheck', 'fn main() { ERR }\n'));
  check('5c cargo check never ran: not checked', !clean(t) && /not checked/i.test(t) && /rustc/.test(t), t);

  const long = 'aNameThatIsMuchLongerThanFiftyCharactersSoThePreviewCutIt';
  const r = project('rename', { 'r.ts': 'export const v = 1;\n' });
  t = await s.call('lsp_rename', { file: join(r, 'r.ts'), line: 1, character: 13, newName: long });
  check('5d the rename preview shows the whole new name', t.includes(`1:14-1:15: "${long}"`), t);
  s.stop();
}
// The edit hook asks the same clients through dist/.
const hook = await import(DIST);
const edit = (file, beforeText, afterText, budgetMs = 20000) => hook.editDiagnostics({ file, beforeText, afterText, budgetMs, waitReadyMs: 0 });
const codes = (list) => JSON.stringify(list.map((d) => d.code ?? d.message));
{
  const A = 'import { val } from "./b";\nexport const x: number = val;\n';
  const p = project('hookdep', { 'a.ts': A, 'b.ts': 'export const val: number = 1;\n' });
  let r = await edit(join(p, 'a.ts'), A, A);
  check('1m hook: clean (control)', r.answered && r.after.length === 0, codes(r.after));
  write('hookdep/b.ts', 'export const val: string = "s";\n');
  r = await edit(join(p, 'a.ts'), A, A);
  check('1n hook: a dependency changed outside is seen', codes(r.after).includes('2322'), codes(r.after));
}
{
  process.env.PATH = fakeEnv.PATH;
  const p = project('hold', { 'a.yaml': 'a: ERR\n', 'b.yaml': 'b: 1\n' });
  // The second edit refreshes from disk while the first still asks about its pre-edit text.
  const [r] = await Promise.all([edit(join(p, 'a.yaml'), 'a: 1\n', 'a: ERR\n'), edit(join(p, 'b.yaml'), 'b: 0\n', 'b: 1\n')]);
  check('1o hook: the pre-edit text is not overwritten by another edit', r.before.length === 0 && r.after.length === 1, `before=${codes(r.before)} after=${codes(r.after)}`);
}
await hook.disconnectAll();

rmSync(dir, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
