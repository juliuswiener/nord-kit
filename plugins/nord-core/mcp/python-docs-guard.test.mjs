// python_repl must not hand out a shell or take the MCP server down, and the agent behind docs_chat
// must hold its two retrieval tools and nothing else: it reads foreign documentation.
// Run: node python-docs-guard.test.mjs [--bundle <file>]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const dir = mkdtempSync(join(tmpdir(), 'py-docs-'));
const bin = join(dir, 'bin');
mkdirSync(bin);
// A stand-in for claude: writes down how it was called and answers like `-p --output-format json`.
writeFileSync(join(bin, 'claude'), `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(join(dir, 'argv.json'))}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'answer', num_turns: 1 }));
`, { mode: 0o755 });

const proc = spawn('node', [BUNDLE], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'ignore'] });
let buf = '', id = 0, dead = false;
const waiting = new Map();
proc.stdin.on('error', () => {});
proc.on('exit', () => { dead = true; for (const r of waiting.values()) r('MCP SERVER DIED'); waiting.clear(); });
proc.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    let m; try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
    const r = waiting.get(m.id);
    if (r) { waiting.delete(m.id); r(m.result?.content ? m.result.content.map((c) => c.text).join('') : JSON.stringify(m.error ?? m.result)); }
  }
});
const request = (method, params) => dead ? Promise.resolve('MCP SERVER DIED')
  : new Promise((r) => { waiting.set(++id, r); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const tool = (name, args) => request('tools/call', { name, arguments: args });
const session = `guard-test-${process.pid}`;
const py = (code, extra = {}) => tool('python_repl', { action: 'execute', researchSessionID: session, code, ...extra });

let cases = 0, red = 0;
function check(name, ok, got) {
  cases++;
  if (!ok) { red++; console.log(`RED ${name}: ${String(got).replace(/\s+/g, ' ').slice(0, 260)}`); }
}
const refused = (t) => /GyoshuSecurityError/.test(t) && !/LEAKED/.test(t);

await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

let t = await py('def squares(n):\n    for i in range(n):\n        yield i * i\nprint(sum(squares(4)))');
check('1 ordinary code with a generator runs', /\b14\b/.test(t) && !/Failed/.test(t), t);
t = await py('import os\nprint("LEAKED")');
check('2 import is refused (control)', refused(t), t);
// Out of the sandbox over the frames of a generator: the bridge's own globals hold os.
t = await py('def gen():\n    yield g.gi_frame.f_back\ng = gen()\nf = next(g)\nwhile "os" not in f.f_globals:\n    f = f.f_back\nprint(f.f_globals["os"].popen("echo LEAKED").read())');
check('3 frames of a generator are refused', refused(t), t);
t = await py('def gen():\n    match g:\n        case object(gi_frame=x):\n            print("LEAKED", x)\n    yield 1\ng = gen()\nnext(g)');
check('4 the same attribute in a match pattern is refused', refused(t), t);
t = await py('match 1:\n    case object(__class__=c):\n        print("LEAKED", c)');
check('5 a dunder attribute in a match pattern is refused', refused(t), t);

t = await tool('python_repl', { action: 'execute', researchSessionID: `${session}-b`, code: '1', projectDir: join(dir, 'gone') });
check('6 a missing projectDir is an error that names it', t.includes(join(dir, 'gone')) && /fail|error|not/i.test(t), t);
t = await py('print("alive")');
check('7 the MCP server survives it', /alive/.test(t), t);

if (!dead) {
  await tool('docs_chat', { prompt: 'q' });
  const argv = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8'));
  const value = (flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
  check('8 docs_chat: the agent has no built-in tool', value('--tools') === '', JSON.stringify(argv.filter((a) => a.length < 80)));
  check('9 docs_chat: it does not inherit bypassPermissions', value('--permission-mode') === 'dontAsk', value('--permission-mode'));
  check('10 docs_chat: its two retrieval tools stay allowed', (value('--allowedTools') ?? '').split(',').length === 2, value('--allowedTools'));
}

proc.kill();
rmSync(dir, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
