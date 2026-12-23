// ast_grep_replace must not destroy code and must report only what it wrote.
// Run: node ast-replace.test.mjs [--bundle <file>]   (needs @ast-grep/napi installed globally)
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const dir = mkdtempSync(join(tmpdir(), 'ast-replace-'));

const p = spawn('node', [BUNDLE], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
let buf = '', id = 0;
const waiting = new Map();
p.stdin.on('error', () => {});
p.on('exit', () => { for (const r of waiting.values()) r('MCP SERVER DIED'); waiting.clear(); });
p.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    let m; try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
    const r = waiting.get(m.id);
    if (r) { waiting.delete(m.id); r(m.result?.content ? m.result.content.map((c) => c.text).join('') : JSON.stringify(m.error ?? m.result)); }
  }
});
const request = (method, params) => new Promise((r) => { waiting.set(++id, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

let cases = 0, red = 0;
function check(name, ok, got) {
  cases++;
  if (!ok) { red++; console.log(`RED ${name}: ${String(got).replace(/\s+/g, ' ').slice(0, 260)}`); }
}
function file(name, content) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
const read = (path) => readFileSync(path, 'utf8');
const replace = (path, pattern, replacement, extra = {}) =>
  request('tools/call', { name: 'ast_grep_replace', arguments: { pattern, replacement, path, language: 'javascript', dryRun: false, ...extra } });

// --- AK1: meta-variables --------------------------------------------------------------------
let f = file('a.js', '// ü 😀\narr.forEach((x) => { a(x); b("$&"); });\n');
let t = await replace(f, '$OBJ.forEach(($ITEM) => { $$$BODY })', 'for (const $ITEM of $OBJ) { $$$BODY }');
check('1a $$$BODY is replaced by the captured code', read(f) === '// ü 😀\nfor (const x of arr) { a(x); b("$&"); };\n', `${JSON.stringify(read(f))} ${t}`);
f = file('b.js', 'f();\n');
t = await replace(f, 'f($$$ARGS)', 'g(0, $$$ARGS)');
check('1b an empty $$$ capture is empty text', read(f) === 'g(0, );\n', JSON.stringify(read(f)));
f = file('c.js', 'f(1);\n');
t = await replace(f, 'f($A)', 'g($AB)');
check('1c $A does not match inside $AB: an unknown variable writes nothing', read(f) === 'f(1);\n' && /\$AB/.test(t) && /nothing written/i.test(t), `${JSON.stringify(read(f))} ${t}`);
f = file('d.js', 'f(1, 2);\n');
t = await replace(f, 'f($A, $AB)', 'g($AB, $A)');
check('1d names that share a prefix stay apart', read(f) === 'g(2, 1);\n', JSON.stringify(read(f)));
f = file('e.js', 'f(1);\n');
t = await replace(f, 'f($A)', 'g($$$)');
check('1e a bare $$$ writes nothing', read(f) === 'f(1);\n' && /nothing written/i.test(t), `${JSON.stringify(read(f))} ${t}`);
f = file('f.js', 'f("$B");\n');
t = await replace(f, 'f($A)', 'g($A)');
check('1f a $ inside captured code is copied, not expanded', read(f) === 'g("$B");\n', JSON.stringify(read(f)));

// --- AK2: nested matches ---------------------------------------------------------------------
f = file('g.js', 'foo(foo(1));\nfoo(2);\n');
t = await replace(f, 'foo($A)', 'wrapped($A)');
check('2a nested matches do not corrupt the file', read(f) === 'wrapped(foo(1));\nwrapped(2);\n', JSON.stringify(read(f)));
check('2b and the omission is reported', /1 nested match/i.test(t) && /2 replacement/.test(t), t);

// --- AK3: what was not written is not counted ------------------------------------------------
const ro = file('ro/locked.js', 'old(1);\n');
const rw = file('ro/open.js', 'old(2);\n');
chmodSync(ro, 0o444);
t = await replace(join(dir, 'ro'), 'old($A)', 'neu($A)');
check('3a a file that cannot be written is named', /locked\.js/.test(t) && /not written/i.test(t), t);
check('3b and only the written one counts', read(rw) === 'neu(2);\n' && /1 replacement\(s\) in 1 file/.test(t), t);
t = await replace(ro, 'old($A)', 'neu($A)');
check('3c nothing written is not "CHANGES APPLIED"', !/CHANGES APPLIED/.test(t) && read(ro) === 'old(1);\n', t);
chmodSync(ro, 0o644);

const many = join(dir, 'many');
for (let i = 0; i < 1001; i++) file(`many/f${i}.js`, 'old(1);\n');
t = await replace(many, 'old($A)', 'neu($A)');
check('3d the file limit is reported', /limit of 1000 files/i.test(t), t);
t = await request('tools/call', { name: 'ast_grep_search', arguments: { pattern: 'nothing($A)', path: many, language: 'javascript' } });
check('3e and the search says it too', /limit of 1000 files/i.test(t), t);

// --- not UTF-8 -------------------------------------------------------------------------------
const latin = Buffer.from('const s = "gr\xfc\xdf";\nold(1);\n', 'latin1');
f = file('latin.js', latin);
t = await replace(f, 'old($A)', 'neu($A)');
check('4a a file that is not UTF-8 is left as it is', readFileSync(f).equals(latin) && /UTF-8/.test(t), t);
f = file('bom.js', '\ufeffold(1);\n');
t = await replace(f, 'old($A)', 'neu($A)');
check('4b a byte order mark survives', read(f) === '\ufeffneu(1);\n', JSON.stringify(read(f)));

p.kill();
rmSync(dir, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
