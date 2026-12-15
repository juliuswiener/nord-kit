#!/usr/bin/env node
/**
 * Pins the memory limit of the MCP shell: a command that grows past the limit is killed, alone, and the
 * server, its output format and its other behaviour stay as they were.
 * Rule: vault ticket die-shell-der-worker-hat-keine-speichergrenze-ein-python-skript-belegte-14-gb
 * (2026-12-13: one python3 command of a worker held 14.4 GB, MemAvailable fell to 1.6 GB).
 *
 *   node bash-memlimit.test.mjs [--bundle <path>]
 *   exit 0 = every case holds, 1 = a case is red, 2 = the probe could not run; prints "N cases, M red"
 *
 * Probes the BUILT bundle (default ../bridge/mcp-server.cjs) over stdio JSON-RPC, like bash-cwd-notice.test.mjs.
 * The server is started with a 64M limit (NORD_SHELL_MEMORY_MAX=64M, NORD_SHELL_SWAP_MAX=0), so no case holds
 * more than 200 MB. MemoryMax alone does not kill, it swaps out (audits/2026-08-25-memorymax-toetet-nicht-ohne-swapmax),
 * hence the swap limit 0 here. Needs `systemd-run --user`, python3 and systemctl; without them the cases are red,
 * on purpose (no silent skip). Needs Node >= 20 and git, installs nothing.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NOTICE = '[memory limit:';
const argv = process.argv.slice(2);
const bi = argv.indexOf('--bundle');
const bundle = resolve(bi >= 0 ? argv[bi + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs'));
if (!existsSync(bundle)) {
  console.error(`bash-memlimit: bundle not found: ${bundle}`);
  process.exit(2);
}

const env = { ...process.env, NORD_SHELL_MEMORY_MAX: '64M', NORD_SHELL_SWAP_MAX: '0' };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];

let cases = 0;
let red = 0;
const check = (name, ok, got) => {
  cases++;
  if (!ok) { red++; console.log(`FAIL ${name}: ${String(got).slice(0, 300)}`); }
};

/** One server per experiment. `serverEnv` replaces the environment of that server. */
function withServer(root, serverEnv, body) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [bundle], { cwd: root, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const waiting = new Map();
    let buf = '';
    let id = 10;
    const end = (err, value) => {
      clearTimeout(timer);
      try { child.kill(); } catch { /* gone */ }
      err ? fail(err) : done(value);
    };
    const timer = setTimeout(() => end(new Error('no answer within 60 s')), 60000);
    child.on('error', end);
    child.on('exit', (code) => end(new Error(`bundle exited early (code ${code})`)));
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
    const rpc = (method, params) => new Promise((r) => {
      waiting.set(++id, r);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const call = async (name, args) => {
      const msg = await rpc('tools/call', { name, arguments: args });
      return msg.result?.content?.[0]?.text ?? JSON.stringify(msg);
    };
    const bash = (command, extra = {}) => call('Bash', { command, ...extra });
    rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bash-memlimit', version: '1' } })
      .then(() => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return body({ call, bash, alive: () => child.exitCode === null });
      })
      .then((v) => end(null, v), (e) => end(e));
  });
}

/** An answer is a head (every line before "--- stdout ---"), the stdout section and the stderr section. */
const parts = (text) => {
  const lines = text.split('\n');
  const i = lines.indexOf('--- stdout ---');
  const rest = i < 0 ? '' : lines.slice(i + 1).join('\n');
  const [out, ...err] = rest.split('\n--- stderr ---\n');
  return { head: i < 0 ? lines : lines.slice(0, i), out: out.trim(), err: err.join('').trim() };
};
const exitCode = (head) => Number((head.find((l) => l.startsWith('Exit code: ')) ?? 'Exit code: NaN').slice(11));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** python3 grows by 8 MB steps, touching every page, and prints "done N" only when it got all N MB. */
const GROW = (mb) => `python3 -I -c 'keep=[]
for i in range(${mb}//8):
    b=bytearray(8*1024*1024); b[::4096]=b"\\x01"*(len(b)//4096); keep.append(b); print("alloc",(i+1)*8,flush=True)
print("done",${mb},flush=True)'`;

/** Names of the failed user units. A killed scope that is not collected stays in this list. */
const failedUnits = () => new Set(
  execFileSync('systemctl', ['--user', '--failed', '--no-legend', '--plain'], { encoding: 'utf8' })
    .split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean),
);

const base = realpathSync(mkdtempSync(join(tmpdir(), 'bash-memlimit-')));
const root = join(base, 'work');
mkdirSync(join(root, 'sub'), { recursive: true });
execFileSync('git', ['init', '-q', root], { env });

try {
  // A: the control first. A command under the limit finishes, so a kill below is the limit and not a broken python3.
  await withServer(root, env, async ({ bash }) => {
    const small = parts(await bash(GROW(32)));
    check('A1 control: 32 MB under the 64M limit finishes', exitCode(small.head) === 0 && small.out.endsWith('done 32'), JSON.stringify(small));
  });

  // B: a command over the limit is killed, alone; the server lives, answers the next call, and leaves no failed scope.
  const failedBefore = failedUnits();
  await withServer(root, env, async ({ bash, alive }) => {
    const big = parts(await bash(GROW(200)));
    check('B1 200 MB over the 64M limit does not finish', !big.out.includes('done 200'), JSON.stringify(big));
    check('B2 the call reports a failure', exitCode(big.head) !== 0, JSON.stringify(big.head));
    check('B3 the server is alive', alive(), 'server exited');
    const next = parts(await bash('echo alive'));
    check('B4 the next call works', exitCode(next.head) === 0 && next.out === 'alive', JSON.stringify(next));
  });
  await sleep(1500); // the manager collects a stopped scope a moment after the kill
  const left = [...failedUnits()].filter((u) => !failedBefore.has(u));
  check('B5 the kill leaves no failed scope behind (--collect)', left.length === 0, JSON.stringify(left));

  // C: the shell of every day does not change, and says nothing about the limit.
  await withServer(root, env, async ({ bash, call }) => {
    const plain = await bash('echo hi');
    check('C1 a plain call renders exactly as before', plain.trimEnd() === 'Exit code: 0\n--- stdout ---\nhi', JSON.stringify(plain));
    const split = parts(await bash('echo OUT; echo ERR >&2; exit 7'));
    check('C2 exit code, stdout and stderr stay apart', exitCode(split.head) === 7 && split.out === 'OUT' && split.err === 'ERR', JSON.stringify(split));
    const dollar = parts(await bash('echo "[$$]" "${HOME}"'));
    check('C3 $$ and ${VAR} reach bash unchanged (systemd-run expands them unless told not to)',
      /^\[\d+\] \//.test(dollar.out) && dollar.err === '', JSON.stringify(dollar));
    await bash('cd sub');
    const cwd = parts(await bash('pwd'));
    check('C4 cd persists to the next call', cwd.out === join(root, 'sub'), JSON.stringify(cwd.out));
    const slow = parts(await bash('sleep 30', { timeout: 1000 }));
    check('C5 the timeout still kills the command (exit 124)', exitCode(slow.head) === 124, JSON.stringify(slow.head));

    const started = await bash('sleep 60', { run_in_background: true });
    const jobId = /bash_id: (\S+)/.exec(started)?.[1];
    check('C6 a background job starts', !!jobId, started);
    const killed = await call('KillShell', { shell_id: jobId ?? 'none' });
    check('C7 KillShell stops the background job', /Killed job/.test(killed) && !/Status: running/.test(killed), killed);

    const over = await bash(GROW(200), { run_in_background: true });
    const overId = /bash_id: (\S+)/.exec(over)?.[1];
    let seen = '';
    let last = 'Status: running';
    for (let i = 0; i < 50 && overId && /Status: running/.test(last); i++) {
      await sleep(200);
      last = await call('BashOutput', { bash_id: overId });
      seen += last;
    }
    check('C8 a background job over the limit does not finish', !!overId && !/Status: running/.test(last) && !seen.includes('done 200'), seen);
  });

  // E: the text of a command does not land in the user journal (systemd-run names the scope after the command line, and the journal keeps it).
  const marker = `SECRET_${process.pid}_${Date.now().toString(36)}`;
  await withServer(root, env, async ({ bash }) => {
    await bash(`echo ${marker}`);
  });
  await sleep(1500);
  const journal = execFileSync('journalctl', ['--user', '--since', '2 min ago', '--no-pager'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  check('E1 the command text is not in the user journal (--description)', !journal.includes(marker), 'marker found in the journal');

  // D: no systemd-run --user, no limit: the command still runs, and the one notice says why.
  await withServer(root, { ...env, XDG_RUNTIME_DIR: '/nonexistent', DBUS_SESSION_BUS_ADDRESS: '' }, async ({ bash }) => {
    const first = parts(await bash('echo hi'));
    check('D1 the command runs without systemd-run --user', exitCode(first.head) === 0 && first.out === 'hi', JSON.stringify(first));
    check('D2 one notice line says there is no limit', first.head.filter((l) => l.startsWith(NOTICE)).length === 1, JSON.stringify(first.head));
    const second = parts(await bash('echo hi'));
    check('D3 the notice is not repeated', second.head.filter((l) => l.startsWith(NOTICE)).length === 0, JSON.stringify(second.head));
  });
} catch (e) {
  console.error(`bash-memlimit: could not run: ${e?.stack ?? e}`);
  rmSync(base, { recursive: true, force: true });
  process.exit(2);
}
rmSync(base, { recursive: true, force: true });

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
