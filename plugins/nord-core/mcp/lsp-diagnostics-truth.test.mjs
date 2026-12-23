// The LSP tools must never report "clean" (or a position) for a state they did not check.
// Run: node lsp-diagnostics-truth.test.mjs [--bundle <file>]   (needs tsc 7 on PATH)
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
await hook.disconnectAll();

rmSync(dir, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
