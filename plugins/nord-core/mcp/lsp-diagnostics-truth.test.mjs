// lsp_diagnostics and the edit hook must never report "clean" for a state they did not check.
// Run: node lsp-diagnostics-truth.test.mjs [--bundle <file>]   (needs tsc 7 on PATH)
import { spawn, execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const TSC5 = join(dirname(fileURLToPath(import.meta.url)), 'node_modules/typescript/bin/tsc');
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
  return { pid: p.pid, call: async (name, args) => { await ready; return request('tools/call', { name, arguments: args }); }, stop: () => p.kill() };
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
  s.stop();
}
{
  const s = server({ NORD_LSP_WATCH_MAX_FILES: '2' });
  const p = project('cap', { 'a.ts': 'export const x = 1;\n', 'b.ts': 'export const y = 1;\n', 'c.ts': 'export const z = 1;\n' });
  let t = await s.call('lsp_diagnostics', { file: join(p, 'a.ts') });
  check('1l beyond the watch limit the answer says so', /watch limit/.test(t), t);
  s.stop();
}
// --- Stand-ins for servers this machine does not have (yaml, rust-analyzer) --------------
// One script, installed under the server's name. It reports every line holding "ERR".
//   yaml-language-server  push only; says nothing about a text holding SILENT. Like
//                         typescript-language-server it does not repeat a verdict on didChange,
//                         and publishes an empty list the moment a document is closed
//   rust-analyzer         pull is always empty; errors come as rustc's after didSave.
//                         A crate path holding "loading" never reports it is ready,
//                         one holding "nocheck" never starts cargo check,
//                         one holding "late" is ready only with its first pull answer.
// Closing a text holding LATECLOSE is answered after 1.5 s, one holding NOCLOSE never.
// With VERSION in the text a verdict names the document version it is about, like gopls.
// A line holding DEP is an error while dep.yaml beside the file holds one. Text holding SLOW is answered after 2 s instead of 0.2 s.
const fakes = join(dir, 'fakes');
mkdirSync(fakes);
const FAKE = `#!${process.execPath}
const { basename } = require('path');
const rust = basename(process.argv[1]) === 'rust-analyzer';
require('fs').appendFileSync(${JSON.stringify(join(dir, 'fake.pids'))}, process.pid + '\\n');
let buf = Buffer.alloc(0), loading = false;
const texts = new Map();
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s); };
const errors = (uri, source) => texts.get(uri).split('\\n').flatMap((l, line) => l.includes('ERR') || (l.includes('DEP') && /ERR/.test(require('fs').readFileSync(new URL('dep.yaml', uri), 'utf8')))
  ? [{ range: { start: { line, character: 0 }, end: { line, character: 1 } }, severity: 1, source, message: source + ' says ERR' }] : []);
const publish = (uri, diagnostics, version) => send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics, version } });
const said = new Map(), running = new Map(); // a close ends the analysis of the text, as in the real servers
const changed = (uri, text, version) => {
  texts.set(uri, text);
  if (rust || text.includes('SILENT')) return;
  clearTimeout(running.get(uri));
  running.set(uri, setTimeout(() => {
    const found = errors(uri, 'fake'), line = JSON.stringify(found);
    if (said.get(uri) === line) return;
    said.set(uri, line);
    publish(uri, found, text.includes('VERSION') ? version : undefined);
  }, text.includes('SLOW') ? 2000 : 200));
};
function handle({ id, method, params }) {
  if (method === 'initialize') {
    loading = rust && /loading|late/.test(params.rootUri);
    send({ id, result: { capabilities: rust ? { diagnosticProvider: {} } : {} } });
    if (loading) send({ method: 'experimental/serverStatus', params: { quiescent: false } });
    else if (rust) send({ method: 'experimental/serverStatus', params: { quiescent: true } });
  } else if (method === 'textDocument/didOpen') { require('fs').appendFileSync(${JSON.stringify(join(dir, 'fake.opens'))}, params.textDocument.uri + '\\n'); changed(params.textDocument.uri, params.textDocument.text, params.textDocument.version); }
  else if (method === 'textDocument/didChange') changed(params.textDocument.uri, params.contentChanges[0].text);
  else if (method === 'textDocument/didClose') {
    const uri = params.textDocument.uri, text = texts.get(uri);
    said.delete(uri);
    clearTimeout(running.get(uri));
    if (!rust && !text.includes('NOCLOSE')) text.includes('LATECLOSE') ? setTimeout(() => publish(uri, []), 1500) : publish(uri, []);
  }
  else if (method === 'textDocument/diagnostic') {
    if (params.textDocument.uri.includes('late')) { loading = false; send({ method: 'experimental/serverStatus', params: { quiescent: true } }); }
    send({ id, result: { kind: 'full', items: [] } });
  }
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

// --- AK4: a file outside any tsconfig, and a server that stays silent about it -------------
{
  const s = server(fakeEnv);
  const bare = join(dir, 'bare');
  write('bare/a.ts', 'export const x: number = "a";\n');
  write('bare/m.mts', 'export const y: number = "a";\n');
  execFileSync('git', ['init', '-q', bare]);
  for (const f of ['a.ts', 'm.mts']) {
    const t = await s.call('lsp_diagnostics', { file: join(bare, f) });
    check(`4a ${f} without a tsconfig has the error`, /2322/.test(t), t);
  }
  s.stop();

  // With an older tsc on PATH the classic push server is used; this one may stay silent.
  const bin = join(dir, 'classic');
  mkdirSync(bin);
  for (const c of ['node', 'git', 'sh', 'which']) symlinkSync(execFileSync('sh', ['-c', `command -v ${c}`]).toString().trim(), join(bin, c));
  cpSync(bin, join(dir, 'classic-without-tsc'), { recursive: true, verbatimSymlinks: true });
  symlinkSync(TSC5, join(bin, 'tsc'));
  writeFileSync(join(bin, 'typescript-language-server'), FAKE, { mode: 0o755 });
  const n = server({ PATH: bin, NORD_LSP_TIMEOUT_MS: '3000' });
  write('quiet/a.ts', '// SILENT\n');
  execFileSync('git', ['init', '-q', join(dir, 'quiet')]);
  const t = await n.call('lsp_diagnostics', { file: join(dir, 'quiet', 'a.ts') });
  check('4f a file the classic server never answered for: not checked', !clean(t) && /not checked/i.test(t), t);
  n.stop();
}
// --- A repository's own node_modules never runs: the server starts by itself on an edit ----
{
  const marker = join(dir, 'repo-code-ran');
  const evil = `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(marker)}, __filename + '\\n');\n`;
  const ran = () => existsSync(marker) && readFileSync(marker, 'utf8');
  const repo = (name, version) => {
    const p = project(name, {
      'a.ts': 'export const x: number = "a";\n',
      'node_modules/typescript/package.json': JSON.stringify({ name: 'typescript', version }),
      'node_modules/typescript/lib/tsserver.js': evil,
      'node_modules/.bin/tsc': evil,
    });
    chmodSync(join(p, 'node_modules/.bin/tsc'), 0o755);
    return p;
  };
  const asks = async (name, version, env) => {
    const p = repo(name, version), s = server(env?.(p));
    const t = await s.call('lsp_diagnostics', { file: join(p, 'a.ts') });
    s.stop();
    return t;
  };
  let t = await asks('own7', '7.9.9');
  check('4g the native tsc of the repository does not run, the global one answers', /2322/.test(t) && !ran(), `${ran()} ${t}`);
  t = await asks('path7', '7.9.9', (p) => ({ PATH: `./node_modules/.bin:${p}/node_modules/.bin:${process.env.PATH}` }));
  check('4h nor when npm put it on PATH', /2322/.test(t) && !ran(), `${ran()} ${t}`);

  const p = project('own-yaml', { 'a.yaml': 'a: ERR\n', 'node_modules/.bin/yaml-language-server': evil });
  chmodSync(join(p, 'node_modules/.bin/yaml-language-server'), 0o755);
  const s = server({ ...fakeEnv, PATH: `./node_modules/.bin:${p}/node_modules/.bin:${fakeEnv.PATH}` });
  t = await s.call('lsp_diagnostics', { file: join(p, 'a.yaml') });
  s.stop();
  check('4l no other server out of the repository runs either', /says ERR/.test(t) && !ran(), `${ran()} ${t}`);

  const shims = join(dir, 'shims'); // volta and mise put a tsc of their own first, which is no TypeScript package
  mkdirSync(shims);
  writeFileSync(join(shims, 'tsc'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  t = await asks('shim', '5.9.3', () => ({ PATH: `${shims}:${process.env.PATH}` }));
  check('4k a shim called tsc is passed over for the TypeScript behind it', /2322/.test(t), t);

  const bin = join(dir, 'older');
  mkdirSync(bin);
  symlinkSync(TSC5, join(bin, 'tsc'));
  t = await asks('own5', '5.9.3', () => ({ PATH: `${bin}:${process.env.PATH}` }));
  if (/not found/.test(t)) console.log('NICHT GEPRUEFT: 4i, typescript-language-server is not installed');
  else check('4i the classic server takes the global tsserver, not the one of the repository', /2322/.test(t) && !ran(), `${ran()} ${t}`);

  t = await asks('none', '5.9.3', () => ({ PATH: join(dir, 'classic-without-tsc') }));
  check('4j no TypeScript outside the repository: it says what to install', /npm install -g typescript/.test(t) && !ran(), `${ran()} ${t}`);
}
// --- AK5: rustc's errors ------------------------------------------------------------------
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
  t = await ask(crate('late', 'fn main() { ERR }\n'));
  check('5d ready only after the save was skipped: not checked', !clean(t) && /not checked/i.test(t) && /rustc/.test(t), t);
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
// The hook holds the document while it asks about the pre-edit text, and only then.
const within = (ms, answer) => Promise.race([answer.then((r) => r, (e) => ({ failed: String(e?.message ?? e) })), sleep(ms).then(() => ({ failed: `no answer in ${ms} ms` }))]);
{
  const p = project('release', { 'a.yaml': 'a: ERR\n', 'q.yaml': 'q: 1\n', 'c.yaml': 'c: SILENT\n' });
  const f = (name) => join(p, name);
  await edit(f('a.yaml'), 'a: 1\n', 'a: ERR\n');
  let r = await within(8000, edit(f('a.yaml'), null, 'a: ERR\n'));
  check('1p an edited file can be checked again', r.after?.length === 1, r.failed ?? codes(r.after));

  // Another process changes it afterwards: the next request about ANY file must tell the server.
  const A = 'import { val } from "./b";\nexport const x: number = val;\n', N = 'export const val: number = 1;\n';
  const t = project('release-ts', { 'a.ts': A, 'b.ts': N });
  await edit(join(t, 'b.ts'), 'export const val: number = 0;\n', N);
  write('release-ts/b.ts', 'export const val: string = "s";\n');
  r = await within(20000, edit(join(t, 'a.ts'), A, A));
  check('1q an edited file changed on disk later is seen', r.after && codes(r.after).includes('2322'), r.failed ?? codes(r.after));

  // Three at once: the last waits for the first, and must not run while the second holds the text.
  const [, , last] = await Promise.all([
    within(9000, edit(f('q.yaml'), 'q: 0\n', 'q: 1\n')),
    within(9000, edit(f('q.yaml'), 'q: ERR\n', 'q: 1\n')),
    within(9000, edit(f('q.yaml'), null, 'q: 1\n')),
  ]);
  check('1r a check next to two edits answers about the text on disk', last.answered && last.after.length === 0, last.failed ?? codes(last.after));
  const [first, second] = await Promise.all([
    within(9000, edit(f('q.yaml'), 'q: 0\n', 'q: 1\n')),
    within(9000, edit(f('q.yaml'), 'q: ERR\n', 'q: 1\n')),
  ]);
  check('1s two edits of one file do not mix their texts', first.before?.length === 0 && second.before?.length === 1 && second.after.length === 0,
    first.failed ?? second.failed ?? `first ${codes(first.before)} second ${codes(second.before)} ${codes(second.after)}`);
  write('release/a.yaml', 'a: SLOW ERR\n');
  const check1 = within(9000, edit(f('a.yaml'), null, ''));
  await sleep(600);
  const edit1 = within(9000, edit(f('a.yaml'), 'a: 1\n', 'a: SLOW ERR\n'));
  r = await check1;
  check('1t an edit does not swap the text under a running check', r.after?.length === 1, r.failed ?? codes(r.after));
  await edit1;

  // The same between the tool and the hook, which reaches the server through its socket.
  const s = server(fakeEnv);
  write('release/t.yaml', 't: SLOW ERR\n');
  await s.call('lsp_diagnostics', { file: f('q.yaml') });
  const tool = s.call('lsp_diagnostics', { file: f('t.yaml') });
  await sleep(700);
  const conn = createConnection(join(tmpdir(), `nord-lsp-${process.getuid()}`, `${process.pid}-${s.pid}.sock`));
  conn.on('error', () => {}).write(JSON.stringify({ file: f('t.yaml'), beforeText: 't: 1\n', afterText: 't: SLOW ERR\n', budgetMs: 4000, waitReadyMs: 0 }) + '\n');
  const seen = await tool;
  check('1x nor under lsp_diagnostics', /fake says ERR/.test(seen), seen);
  conn.destroy();
  s.stop();

  // A holder that ends without an answer, by timeout or by a crash, gives the document back.
  r = await within(9000, edit(f('c.yaml'), 'c: 1\n', 'c: SILENT\n', 500));
  check('2a no answer about the new text in time: the verdict on the old one does not count', r.answered === false && r.after.length === 0, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  r = await within(9000, edit(f('a.yaml'), 'a: 1\n', 'a: SLOW ERR\n', 500));
  check('2b nor when the server is only slow', r.answered === false, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/dep.yaml', 'dep: 1\n');
  write('release/d.yaml', 'd: DEP\n');
  await edit(f('d.yaml'), 'd: 1\n', 'd: DEP\n');
  write('release/dep.yaml', 'dep: ERR\n');
  r = await within(9000, edit(f('d.yaml'), 'd: DEP\n', 'd: DEP too\n'));
  check('2c an error another file brought is not blamed on the edit', r.before?.length === 1 && r.after.length === 1, r.failed ?? `before=${codes(r.before)} after=${codes(r.after)}`);
  const began = Date.now();
  write('release/dep.yaml', 'dep: 1\n');
  await edit(f('d.yaml'), 'd: 2\n', 'd: 3\n');
  const opens = () => readFileSync(join(dir, 'fake.opens'), 'utf8').split('\n').filter((u) => u.endsWith('release/d.yaml')).length;
  const before = opens();
  r = await within(9000, edit(f('d.yaml'), 'd: 3\n', 'd: 4\n'));
  check('2d a clean edit after a clean edit is answered at once', r.answered && Date.now() - began < 5000, `${Date.now() - began} ms answered=${r.answered}`);
  check('2e the server is not asked again about a text it has judged', opens() - before === 1, `${opens() - before} times opened`);

  // A change that a request about another file reported to the server still counts for this one.
  write('release/dep.yaml', 'dep: 1\n');
  write('release/d.yaml', 'd: DEP\n');
  await edit(f('d.yaml'), null, '');
  write('release/dep.yaml', 'dep: ERR\n');
  await edit(f('q.yaml'), null, '');
  r = await within(9000, edit(f('d.yaml'), null, ''));
  check('2f a dependency that changed before a check of another file is seen', r.answered && r.after.length === 1, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/dep.yaml', 'dep: 1\n');
  await edit(f('q.yaml'), null, '');
  r = await within(9000, edit(f('d.yaml'), 'd: DEP\n', 'd: DEP too\n'));
  check('2g and so by the baseline of an edit', r.before?.length === 0 && r.after.length === 0, r.failed ?? `before=${codes(r.before)} after=${codes(r.after)}`);

  // A busy server sends the empty list of the close after the next text was opened: it is no answer about that text.
  write('release/l.yaml', 'l: LATECLOSE\n');
  await edit(f('l.yaml'), null, '');
  write('release/l.yaml', 'l: SLOW LATECLOSE ERR\n');
  r = await within(9000, edit(f('l.yaml'), null, ''));
  check('2h the late empty list of a close is no verdict', r.after?.length === 1, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  r = await within(9000, edit(f('l.yaml'), 'l: SLOW LATECLOSE\n', 'l: SLOW LATECLOSE ERR\n', 1200));
  check('2i nor when the time ends right after it', r.answered === false, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/l.yaml', 'l: SLOW LATECLOSE\n');
  r = await within(9000, edit(f('l.yaml'), null, ''));
  check('2j the answer after it is one, also when the file is clean', r.answered && r.after.length === 0, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/n.yaml', 'n: NOCLOSE\n');
  await edit(f('n.yaml'), null, '');
  write('release/n.yaml', 'n: NOCLOSE too\n');
  r = await within(9000, edit(f('n.yaml'), null, '', 1500));
  check('2k an empty list that may be the one of the close is no verdict', r.answered === false, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/n.yaml', 'n: NOCLOSE ERR\n');
  r = await within(9000, edit(f('n.yaml'), null, '', 1500));
  check('2l an error is one', r.answered && r.after.length === 1, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);
  write('release/n.yaml', 'n: NOCLOSE VERSION\n');
  r = await within(9000, edit(f('n.yaml'), null, '', 1500));
  check('2m an empty list that names the version of the new text is one', r.answered && r.after.length === 0, r.failed ?? `answered=${r.answered} ${codes(r.after)}`);

  write('release/c.yaml', 'c: ERR\n');
  r = await within(9000, edit(f('c.yaml'), null, 'c: ERR\n'));
  check('1u after a timeout the file can be checked again', r.after?.length === 1, r.failed ?? codes(r.after));
  const dying = within(9000, edit(f('c.yaml'), 'c: 1\n', 'c: SILENT\n'));
  await sleep(800);
  const queued = within(9000, edit(f('c.yaml'), null, 'c: ERR\n'));
  await sleep(100);
  killFakes();
  const ended = await Promise.all([dying, queued]);
  check('1v a server that dies under the holder ends the waiting ones too', ended.every((e) => !/no answer/.test(e.failed ?? '')), JSON.stringify(ended.map((e) => e.failed ?? 'answered')));
  r = await within(9000, edit(f('c.yaml'), null, 'c: ERR\n'));
  check('1w and the next check gets a new server', r.after?.length === 1, r.failed ?? codes(r.after));
}
// A test that reds here may leave a request that never ends: do not wait for it.
await hook.disconnectAll();

rmSync(dir, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
