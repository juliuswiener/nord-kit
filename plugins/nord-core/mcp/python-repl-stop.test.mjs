// Running python_repl code must be stoppable, end with the MCP server, and stay in its project.
// Run: node python-repl-stop.test.mjs [--bundle <file>]   (Linux, python3 on PATH)
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const dir = mkdtempSync(join(tmpdir(), 'py-'));
const runtime = mkdtempSync(join(tmpdir(), 'rt-')); // private: the bridges of this run only
for (const p of ['a', 'b']) mkdirSync(join(dir, p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function server(project = 'a') {
  const p = spawn('node', [BUNDLE], { cwd: join(dir, project), env: { ...process.env, XDG_RUNTIME_DIR: runtime }, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '', id = 0;
  const waiting = new Map();
  p.stdin.on('error', () => {});
  p.on('exit', () => { for (const r of waiting.values()) r('MCP SERVER DIED'); waiting.clear(); });
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let m; try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
      const r = waiting.get(m.id);
      if (r) { waiting.delete(m.id); r(m.result?.content ? m.result.content.map((c) => c.text).join('') : JSON.stringify(m.result ?? m.error)); }
    }
  });
  const request = (method, params) => new Promise((r) => { waiting.set(++id, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const ready = request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    .then(() => p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'));
  const repl = async (action, researchSessionID, extra = {}) => { await ready; return request('tools/call', { name: 'python_repl', arguments: { action, researchSessionID, ...extra } }); };
  return { p, repl, run: (session, code, extra = {}) => repl('execute', session, { code, ...extra }), list: async () => { await ready; return request('tools/list', {}); } };
}
const bridges = () => {
  const root = join(runtime, 'nord');
  try {
    return readdirSync(root).flatMap((d) => { try { return [JSON.parse(readFileSync(join(root, d, 'bridge_meta.json'), 'utf8')).pid]; } catch { return []; } });
  } catch { return []; }
};
const alive = (pid) => { try { process.kill(pid, 0); return !/\bZ\b/.test(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].slice(0, 2)); } catch { return false; } };
const gone = async (pid, ms) => { const end = Date.now() + ms; while (alive(pid) && Date.now() < end) await sleep(100); return !alive(pid); };
/** Resolve with the answer, or with a marker after ms. */
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => `NO ANSWER within ${ms} ms`)]);

let cases = 0, red = 0;
function check(name, ok, got) {
  cases++;
  if (!ok) { red++; console.log(`RED ${name}: ${String(got).replace(/\s+/g, ' ').slice(0, 260)}`); }
}
const LOOP = 'while True:\n    pass';
const STUBBORN = 'while True:\n    try:\n        while True:\n            pass\n    except KeyboardInterrupt:\n        pass';
const seen = new Set();
const remember = () => bridges().forEach((pid) => seen.add(pid));

// --- AK4: interrupt -----------------------------------------------------------------------
{
  const s = server();
  await s.run('stop', 'x = 41');
  let t = await within(s.repl('interrupt', 'stop'), 8000);
  check('4a interrupt with nothing running says so', /nothing is running/i.test(t), t);
  let running = s.run('stop', LOOP);
  await sleep(1000);
  let began = Date.now();
  t = await within(s.repl('interrupt', 'stop'), 8000);
  check('4b interrupt stops running code at once', /interrupted/i.test(t) && Date.now() - began < 5000, `${Date.now() - began} ms ${t}`);
  t = await within(running, 3000);
  check('4c the running call ends as interrupted', /KeyboardInterrupt|interrupted/i.test(t), t);
  t = await within(s.run('stop', 'print(x + 1)'), 8000);
  check('4d the variables survive', /\b42\b/.test(t), t);
  remember();
  running = s.run('stubborn', STUBBORN);
  await sleep(1000);
  remember();
  const before = bridges();
  t = await within(s.repl('interrupt', 'stubborn'), 15000);
  check('4e code that swallows the interrupt is killed', /force_killed/.test(t), t);
  t = await within(running, 3000);
  check('4f and its call ends, without running the code again', !/NO ANSWER/.test(t), t);
  check('4g one bridge less', bridges().length === before.length - 1, `${before} -> ${bridges()}`);

  // --- AK4: the end of the server ends the code ---------------------------------------------
  const count = bridges().length;
  s.run('end', STUBBORN, { executionTimeout: 3600000 });
  await sleep(1500);
  remember();
  const pids = bridges();
  check('4h setup: a second bridge is running', pids.length === count + 1, pids);
  const exited = new Promise((r) => s.p.once('exit', (code) => r(code)));
  s.p.stdin.end();
  const code = await within(exited, 8000);
  check('4i the server shuts down cleanly in time', code === 0, code);
  for (const pid of pids) check(`4j python process ${pid} ended with the server`, await gone(pid, 2000), 'alive');
}
{
  const s = server();
  s.run('killed', LOOP, { executionTimeout: 3600000 });
  await sleep(1500);
  remember();
  const pid = bridges().find((x) => alive(x));
  s.p.kill('SIGKILL');
  check('4k and also when the server is killed outright', pid !== undefined && await gone(pid, 6000), pid);
}

// --- AK5: one session id, two projects ----------------------------------------------------
{
  const a = server('a'), b = server('b');
  await a.run('analysis', 'secret = 1');
  let t = await b.run('analysis', 'print(secret)');
  check('5a the same id in another project has no such variable', /NameError/.test(t), t);
  t = await a.run('analysis', 'print(secret)', { projectDir: join(dir, 'b') });
  check('5b nor with that project as projectDir', /NameError/.test(t), t);
  t = await a.run('analysis', 'print(secret)', { projectDir: join(dir, 'a') });
  check('5c and its own project still has it', /(^|\s)1(\s|$)/.test(t) && !/NameError/.test(t), t);
  remember();
  a.p.stdin.end();
  b.p.stdin.end();
}

// --- small ones ----------------------------------------------------------------------------
{
  const s = server();
  let began = Date.now();
  let t = await within(s.run('small', LOOP, { executionTimeout: 500 }), 8000);
  check('6a a time limit under one second still limits', /TimeoutError|timed out/i.test(t) && Date.now() - began < 5000, t);
  t = await within(s.run('small', 'print("€" * 40000)'), 8000);
  check('6b characters split over two packets stay whole', t.includes('€€€') && !t.includes('\ufffd'), `${(t.match(/\ufffd/g) || []).length} replacement characters`);
  const tools = await s.list();
  const text = JSON.parse(tools).tools.find((x) => x.name === 'python_repl').description;
  check('6c the description promises no library that import cannot reach', !/Supports scientific computing/.test(text) && /import/.test(text), text);
  remember();
  s.p.stdin.end();
}

await sleep(1500);
for (const pid of seen) if (alive(pid)) { check(`no python process left behind (${pid})`, false, 'alive'); process.kill(pid, 'SIGKILL'); }
rmSync(dir, { recursive: true, force: true });
rmSync(runtime, { recursive: true, force: true });
console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
