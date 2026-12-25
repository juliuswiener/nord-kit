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
 * hence the swap limit 0 here. The limit itself needs python3 and a `systemd --user` that answers; without one its
 * cases are left out and a line NICHT GEPRUEFT says so. The rest runs with a stand-in for systemd-run in PATH.
 * Needs Node >= 20 and git, installs nothing.
 */
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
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
    /** Sends the call, takes it back after `ms`. */
    const cancelled = async (command, ms) => {
      void bash(command);
      const requestId = id;
      await sleep(ms);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }) + '\n');
    };
    rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bash-memlimit', version: '1' } })
      .then(() => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return body({ rpc, call, bash, cancelled, alive: () => child.exitCode === null });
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

// The stand-in for systemd-run: it logs its arguments and does what the file `mode` says (ok = run the command).
const stub = join(base, 'stub');
mkdirSync(stub);
const [mode, log, later, stall] = ['mode', 'log', 'later', 'stall'].map((f) => join(stub, f));
writeFileSync(join(stub, 'systemd-run'), `#!/bin/bash
echo "$*" | head -1 >> '${log}'
case "$(cat '${mode}')" in
  hang) exec sleep 600 ;;
  refuse) echo 'Failed to connect to bus: stand-in' >&2; exit 1 ;;
esac
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`, { mode: 0o755 });
// Once the file `later` exists, the server's clock is 61 s ahead: that is how a test waits for the next try.
// While `stall` exists, the server is busy for 1.2 s right after it started systemd-run.
const clock = join(stub, 'clock.cjs');
writeFileSync(clock, `const { existsSync } = require('node:fs');
const now = Date.now; Date.now = () => now() + (existsSync('${later}') ? 61_000 : 0);
const cp = require('node:child_process'); const { spawn } = cp;
cp.spawn = (file, ...rest) => {
  if (file === 'systemd-run' && existsSync('${stall}')) setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200));
  return spawn(file, ...rest);
};`);
const stubEnv = { ...env, PATH: stub + delimiter + env.PATH, NODE_OPTIONS: `--require ${clock}` };
const setMode = (m) => { writeFileSync(mode, m); writeFileSync(log, ''); rmSync(later, { force: true }); };
const tries = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
const notices = (text) => parts(text).head.filter((l) => l.startsWith(NOTICE));
const timed = async (p) => { const t0 = performance.now(); const text = await p; return { text, ms: Math.round(performance.now() - t0) }; };

let scopes = true;
try { execFileSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }); } catch { scopes = false; }
if (!scopes) console.log('NICHT GEPRUEFT: memory limit, systemd --user does not answer');

try {
  if (scopes) {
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

  }

  // C: the shell of every day does not change, and says nothing about the limit.
  setMode('ok');
  await withServer(root, scopes ? env : stubEnv, async ({ bash, call }) => {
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

    if (!scopes) return;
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

  if (scopes) {
  // E: the text of a command does not land in the user journal (systemd-run names the scope after the command line, and the journal keeps it).
  const marker = `SECRET_${process.pid}_${Date.now().toString(36)}`;
  await withServer(root, env, async ({ bash }) => {
    await bash(`echo ${marker}`);
  });
  await sleep(1500);
  const journal = execFileSync('journalctl', ['--user', '--since', '2 min ago', '--no-pager'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  check('E1 the command text is not in the user journal (--description)', !journal.includes(marker), 'marker found in the journal');

  }

  // D: no systemd-run --user, no limit: the command still runs, and the one notice says why.
  await withServer(root, { ...env, XDG_RUNTIME_DIR: '/nonexistent', DBUS_SESSION_BUS_ADDRESS: '' }, async ({ bash }) => {
    const first = parts(await bash('echo hi'));
    check('D1 the command runs without systemd-run --user', exitCode(first.head) === 0 && first.out === 'hi', JSON.stringify(first));
    check('D2 one notice line says there is no limit', first.head.filter((l) => l.startsWith(NOTICE)).length === 1, JSON.stringify(first.head));
    const second = parts(await bash('echo hi'));
    check('D3 the notice is not repeated', second.head.filter((l) => l.startsWith(NOTICE)).length === 0, JSON.stringify(second.head));
  });

  // F: a user manager that no longer answers (2026-12-25: every call of every session waited 5 s for it, and the server with it).
  const once = 'echo run >> runs; cat runs | wc -l; rm runs';
  const ranOnce = (text) => exitCode(parts(text).head) === 0 && parts(text).out === '1';
  setMode('hang');
  await withServer(root, stubEnv, async ({ rpc, bash }) => {
    const first = timed(bash(once));
    await sleep(100);
    const list = await timed(rpc('tools/list', {}));
    const one = await first;
    check('F1 the first command runs, once, after a short wait', ranOnce(one.text) && one.ms < 3000, JSON.stringify(one));
    check('F2 and says that there is no limit', notices(one.text).length === 1 && /off/.test(notices(one.text)[0]), one.text);
    check('F3 the server answers other calls meanwhile', list.ms < 700, `${list.ms} ms`);
    const two = await timed(bash(once));
    check('F4 the next command does not wait again', ranOnce(two.text) && two.ms < 700 && tries() === 1, JSON.stringify({ ...two, tries: tries() }));
    check('F5 and does not repeat the notice', notices(two.text).length === 0, two.text);
    const job = await bash('echo OUT; echo ERR >&2', { run_in_background: true });
    check('F6 a background command starts too', /bash_id: /.test(job), job);
    setMode('ok');
    writeFileSync(later, '');
    const back = await bash(once);
    check('F7 a minute later the scope is tried again, and the answer says that the limit is back', ranOnce(back) && tries() === 1 && /on again/.test(notices(back).join()), back);
    // The manager can stop answering between two commands: a start that worked says nothing about the next one.
    writeFileSync(mode, 'hang'); // not setMode(): the clock must not go back
    const lost = await timed(bash(once));
    check('F8 a start that hangs after good ones is given up too', ranOnce(lost.text) && lost.ms < 3000 && /off/.test(notices(lost.text).join()), JSON.stringify(lost));
  });

  // The rest of the start: what is refused, what a job's log holds, what a cancel and a bad directory do.
  setMode('refuse');
  await withServer(root, stubEnv, async ({ bash }) => {
    const refused = await bash(once);
    check('F9 a refused start names its reason once, outside of stderr', ranOnce(refused) && /Failed to connect to bus: stand-in/.test(notices(refused).join()) && parts(refused).err === '', refused);
  });
  for (const m of ['ok', 'refuse']) {
    setMode(m);
    await withServer(root, stubEnv, async ({ bash, call }) => {
      const started = await bash('echo OUT; echo ERR >&2; exit 3', { run_in_background: true });
      await sleep(700);
      const got = await call('BashOutput', { bash_id: /bash_id: (\S+)/.exec(started)?.[1] ?? 'none' });
      check(`F10 (${m}) a job's log holds both streams and nothing else`, /Exit code: 3/.test(got) && got.endsWith('--- new output ---\nOUT\nERR\n'), started + got);
    });
  }
  setMode('hang');
  await withServer(root, stubEnv, async ({ bash, cancelled }) => {
    await cancelled('echo ran > cancelled', 300);
    await sleep(2000);
    check('F11 a call cancelled while its scope starts does not run', !existsSync(join(root, 'cancelled')), 'it ran');
    const next = await bash(once);
    check('F12 the server answers the next call', ranOnce(next), next);
  });
  setMode('ok');
  await withServer(root, stubEnv, async ({ bash }) => {
    mkdirSync(join(root, 'locked'), { mode: 0o000 });
    const shut = await bash('echo never', { cwd: 'locked' });
    chmodSync(join(root, 'locked'), 0o700);
    const next = await bash(once);
    check('F13 a directory that cannot be entered does not switch the limit off', /failed to start/.test(shut) && notices(shut + '\n' + next).length === 0 && tries() === 1, shut + next);
  });

  // The scope is up, but the busy server sees its own time limit first: the start is given up, and must not have run anything.
  setMode('ok');
  writeFileSync(stall, '');
  await withServer(root, stubEnv, async ({ bash }) => {
    const text = await bash('echo run >> twice; wc -l < twice');
    check('F14 a start given up at the last moment does not run the command twice', ranOnce(text) && tries() === 1 && /off/.test(notices(text).join()), text);
  });
  rmSync(stall);

  // G: a size systemd refuses must not switch the limit off.
  setMode('ok');
  await withServer(root, { ...stubEnv, NORD_SHELL_MEMORY_MAX: '8GB', NORD_SHELL_SWAP_MAX: '1g' }, async ({ bash }) => {
    const text = await bash('echo hi');
    const args = readFileSync(log, 'utf8');
    check('G1 the defaults hold instead of a mistyped size', /MemoryMax=6G /.test(args) && /MemorySwapMax=2G /.test(args), args);
    const head = parts(text).head.join('\n');
    check('G2 the answer names the setting and its value', /NORD_SHELL_MEMORY_MAX=8GB/.test(head) && /NORD_SHELL_SWAP_MAX=1g/.test(head) && !/ off /.test(head), text);
    check('G3 once', notices(await bash('echo hi')).length === 0, 'repeated');
  });
  for (const size of ['8G', '1.5G', '512M', '50%', 'infinity', '1073741824']) {
    setMode('ok');
    await withServer(root, { ...stubEnv, NORD_SHELL_MEMORY_MAX: size }, async ({ bash }) => {
      const text = await bash('echo hi');
      check(`G4 ${size} is passed on`, readFileSync(log, 'utf8').includes(`MemoryMax=${size} `) && notices(text).length === 0, text);
    });
  }
} catch (e) {
  console.error(`bash-memlimit: could not run: ${e?.stack ?? e}`);
  rmSync(base, { recursive: true, force: true });
  process.exit(2);
}
rmSync(base, { recursive: true, force: true });

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
