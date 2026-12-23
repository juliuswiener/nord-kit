#!/usr/bin/env node
/**
 * Pins that the MCP shell says "Exit code: 0" only for a command that ran and ended with 0, and that
 * it ends the commands it gives up on.
 * Rule: vault backlog die-shell-der-mcp-meldet-erfolg-fuer-befehle-die-nie-liefen-oder-abgebrochen-wurden
 * (review 2026-12-23, findings b1-6).
 *
 *   node bash-exit-status.test.mjs [--bundle <path>]
 *   exit 0 = every case holds, 1 = a case is red, 2 = the probe could not run; prints "N cases, M red"
 *
 * Probes the BUILT bundle (default ../bridge/mcp-server.cjs) over stdio JSON-RPC, like the other
 * bash-*.test.mjs. Every experiment starts its own server in its own throwaway git repo. Needs
 * Node >= 20, git, python3 and `systemd-run --user`; installs nothing. Every process a case leaves
 * behind is killed at the end.
 */
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const bi = argv.indexOf('--bundle');
const bundle = resolve(bi >= 0 ? argv[bi + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs'));
if (!existsSync(bundle)) {
  console.error(`bash-exit-status: bundle not found: ${bundle}`);
  process.exit(2);
}

const env = { ...process.env };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];

let cases = 0;
let red = 0;
const check = (name, ok, got) => {
  cases++;
  if (!ok) { red++; console.log(`FAIL ${name}: ${String(typeof got === 'string' ? got : JSON.stringify(got)).slice(0, 300)}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const base = realpathSync(mkdtempSync(join(tmpdir(), 'bash-exit-status-')));
let repos = 0;
const freshRepo = () => {
  const dir = join(base, `work${++repos}`);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q', dir], { env });
  return dir;
};

/** One server per experiment. */
async function withServer(body, serverEnv = {}) {
  const root = freshRepo();
  const child = spawn(process.execPath, [bundle], { cwd: root, env: { ...env, ...serverEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  const waiting = new Map();
  let buf = '';
  let id = 10;
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      waiting.get(msg.id)?.(msg);
    }
  });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const request = (method, params) => {
    const myId = ++id;
    const answer = new Promise((r) => {
      waiting.set(myId, r);
      void exited.then((x) => r({ serverExited: x }));
      send({ id: myId, method, params });
    });
    return { id: myId, answer };
  };
  const read = (msg) => ({
    text: msg.result?.content?.[0]?.text ?? JSON.stringify(msg),
    isError: msg.result ? !!msg.result.isError : true,
  });
  const start = (name, args) => {
    const r = request('tools/call', { name, arguments: args });
    return { id: r.id, answer: r.answer.then(read) };
  };
  const call = (name, args) => start(name, args).answer;
  const bash = (command, extra = {}) => call('Bash', { command, ...extra });
  const background = async (command) => {
    const r = await bash(command, { run_in_background: true });
    return { ...r, jobId: /bash_id: (\S+)/.exec(r.text)?.[1], pid: Number(/pid: (\d+)/.exec(r.text)?.[1]) };
  };
  /** Polls until the job leaves 'running'; returns the last answer and all output. */
  const settle = async (jobId, tries = 50) => {
    let last = { text: 'Status: running', isError: false };
    let seen = '';
    for (let i = 0; i < tries && /Status: running/.test(last.text); i++) {
      await sleep(200);
      last = await call('BashOutput', { bash_id: jobId });
      seen += last.text.split('--- new output ---\n')[1]?.replace('(no new output)', '') ?? '';
    }
    return { ...last, seen };
  };
  try {
    await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bash-exit-status', version: '1' } }).answer;
    send({ method: 'notifications/initialized' });
    await body({ root, child, exited, send, start, call, bash, background, settle, alive: () => child.exitCode === null && child.signalCode === null });
  } finally {
    child.kill('SIGKILL');
  }
}

const exitCode = (r) => { const m = /^Exit code: (\d+)$/m.exec(r.text); return m ? Number(m[1]) : null; };
const stdout = (r) => r.text.split('--- stdout ---\n')[1]?.split('\n--- stderr ---')[0] ?? '';
const failed = (r) => r.isError && exitCode(r) !== 0 && !/^Exit code: 0$/m.test(r.text);
const ran = (r, out) => !r.isError && exitCode(r) === 0 && stdout(r).trim() === out;

try {
  // ── 1: a command that never started is not a success ───────────────────────────────────────────
  await withServer(async ({ root, bash, alive }) => {
    await bash('mkdir build && cd build');
    await bash('rmdir ../build');
    const r = await bash('touch proof; echo should-run; exit 7');
    check('1a a deleted working directory is an error, not exit 0', failed(r), r.text);
    check('1b the command did not run anywhere', !existsSync(join(root, 'proof')), 'proof exists');
    const next = await bash('pwd');
    check('1c the next call starts in the root', ran(next, root), next.text);

    await bash('mkdir build && cd build');
    await bash('rmdir ../build');
    const bg = await bash('echo never', { run_in_background: true });
    await sleep(500);
    check('1d a background start in a deleted directory is an error', failed(bg), bg.text);
    check('1e the server survives it', alive(), 'server exited');
  });
  await withServer(async ({ root, bash, alive }) => {
    // A directory that exists but cannot be entered: the spawn itself fails.
    mkdirSync(join(root, 'locked'));
    chmodSync(join(root, 'locked'), 0o000);
    const r = await bash('echo never', { cwd: 'locked' });
    check('1f a failed spawn is an error, not exit 0', failed(r) && /failed to start/.test(r.text), r.text);
    const bg = await bash('echo never', { cwd: 'locked', run_in_background: true });
    await sleep(500);
    check('1g a failed background spawn is an error', failed(bg), bg.text);
    check('1h the server survives the failed background spawn', alive(), 'server exited');
    chmodSync(join(root, 'locked'), 0o700);
    await bash('cd locked');
    chmodSync(join(root, 'locked'), 0o000);
    const stuck = await bash('echo never');
    const next = await bash('pwd');
    check('1i a session directory that became unreachable is an error once, then the root', failed(stuck) && ran(next, root), stuck.text + next.text);
    chmodSync(join(root, 'locked'), 0o700);
  });
} catch (e) {
  console.error(`bash-exit-status: could not run: ${e?.stack ?? e}`);
  process.exit(2);
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
