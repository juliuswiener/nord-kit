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
 * Node >= 20, git and python3; installs nothing. Case 2i also needs a `systemd --user` that answers:
 * without one it is left out and a line NICHT GEPRUEFT says so. Every process a case leaves behind is
 * killed at the end.
 */
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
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
/** True while the process exists and is not a zombie. */
const running = (pid) => {
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};

const base = realpathSync(mkdtempSync(join(tmpdir(), 'bash-exit-status-')));
let repos = 0;
const freshRepo = () => {
  const dir = join(base, `work${++repos}`);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q', dir], { env });
  return dir;
};

/** A red case leaves processes behind: everything still running inside this run's scratch tree. */
function killStrays() {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (readlinkSync(`/proc/${entry}/cwd`).startsWith(base)) process.kill(Number(entry), 'SIGKILL');
    } catch { /* not ours, or gone */ }
  }
}

// A case that hangs must end the run, not the caller's patience.
setTimeout(() => {
  console.error('bash-exit-status: could not run: no end within 4 minutes');
  killStrays();
  process.exit(2);
}, 240_000).unref();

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

  // ── 2: the exit status of a background job ────────────────────────────────────────────────────
  const notDone = (r) => r.isError && exitCode(r) !== 0 && !r.seen.includes('PASSED');
  await withServer(async ({ root, call, background, settle }) => {
    const job = await background('sleep 41 && echo PASSED');
    await sleep(300);
    await call('KillShell', { shell_id: job.jobId });
    const r = await settle(job.jobId);
    check('2a a job stopped by KillShell does not end with exit 0', notDone(r) && exitCode(r) === 143, r.text);

    // The signals a job can get from outside, each sent to its process group.
    for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
      for (const [what, command] of [
        ['a chain', 'sleep 42 && echo PASSED'],
        ['a command that traps it and exits 0', "trap 'exit 0' TERM INT HUP; sleep 42"],
      ]) {
        const j = await background(command);
        await sleep(300);
        process.kill(-j.pid, signal);
        const s = await settle(j.jobId);
        check(`2b ${signal} on ${what} is exit ${code}`, notDone(s) && exitCode(s) === code, s.text);
      }
    }

    for (const [name, command, code, out] of [
      ["2c an own EXIT trap keeps the job's status", "trap 'echo cleanup' EXIT; true", 0, 'cleanup'],
      ['2d exec keeps the status', 'exec true', 0, ''],
      ['2e exec keeps a failing status', 'exec false', 1, ''],
      ['2f exit N arrives', 'echo out; exit 3', 3, 'out'],
      ['2j a command that starts with a dash is run, not read as a shell option', '-n 2>/dev/null', 127, ''],
      ['2g an own EXIT trap keeps a failing status', "trap 'echo cleanup' EXIT; exit 5", 5, 'cleanup'],
    ]) {
      const j = await background(command);
      const s = await settle(j.jobId);
      check(name, /Status: exited/.test(s.text) && exitCode(s) === code && s.isError === (code !== 0) && s.seen.trim() === out, s.text + s.seen);
    }

    const self = await background('kill -9 $$');
    const s = await settle(self.jobId);
    check('2h a job that SIGKILLs its own shell is a failure', s.isError && exitCode(s) !== 0, s.text);

    // Its log holds whatever it printed, and lies in a repository without a .gitignore.
    const dir = join(root, '.nord', 'state', 'shell-jobs', self.jobId);
    const mode = (p) => (statSync(p).mode & 0o777).toString(8);
    check('2k only the owner reads the log of a job', mode(dir) === '700' && mode(join(dir, 'output.log')) === '600', `${mode(dir)} ${mode(join(dir, 'output.log'))}`);
    const listed = execFileSync('git', ['-C', root, 'status', '--short', '-uall'], { env, encoding: 'utf8' });
    check('2l git does not list it', !listed.includes('.nord'), listed);
  });
  // The memory limit hits a grandchild; systemd then stops the whole scope with SIGTERM.
  let scopes = true;
  try { execFileSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }); } catch { scopes = false; }
  if (!scopes) console.log('NICHT GEPRUEFT: memory limit on a grandchild (2i), systemd --user does not answer');
  else await withServer(async ({ background, settle }) => {
    const grow = 'python3 -I -c "b=[bytearray(b\\"x\\")*(8<<20) for i in range(25)]"';
    const job = await background(`cd . && bash -c '${grow}; sleep 5' && echo PASSED`);
    const r = await settle(job.jobId);
    check('2i the memory limit on a grandchild is not exit 0', notDone(r) && exitCode(r) !== null, r.text + r.seen);
  }, { NORD_SHELL_MEMORY_MAX: '64M', NORD_SHELL_SWAP_MAX: '0' });

  // ── 3: a finished command is not a timeout ────────────────────────────────────────────────────
  await withServer(async ({ bash }) => {
    const r = await bash('echo done; sleep 0.5; sleep 43 & echo $! > pid', { timeout: 1500 });
    check('3a a command that ended before its timeout is exit 0, even with a child holding the pipes', ran(r, 'done') && !r.text.includes('timed out'), r.text);
    const k = await bash('kill $(cat pid) && echo gone');
    check('3b the backgrounded child of a finished command is left alone', ran(k, 'gone'), k.text);
  });

  // ── 4: a child that ignores SIGTERM goes with the group ───────────────────────────────────────
  await withServer(async ({ root, call, bash, background }) => {
    const stubborn = (file) => `(trap '' TERM; echo $BASHPID > ${file}; exec sleep 44) & sleep 44`;
    const pidOf = (file) => Number(readFileSync(join(root, file), 'utf8'));
    const t = await bash(stubborn('fg'), { timeout: 1000 });
    await sleep(2500);
    check('4a the timeout kills a child that ignores SIGTERM', exitCode(t) === 124 && !running(pidOf('fg')), t.text);
    const job = await background(stubborn('bg'));
    await sleep(500);
    const k = await call('KillShell', { shell_id: job.jobId });
    // Not the word `forced`: a dead child that nobody reaps (a hanging systemd --user) still counts as alive there.
    check('4b KillShell kills a child that ignores SIGTERM', !running(pidOf('bg')) && /^Killed job/.test(k.text), k.text);
  });

  // ── 5: an ended job is not a running one, polled or not ───────────────────────────────────────
  await withServer(async ({ root, bash, background }) => {
    for (let i = 0; i < 5; i++) await background('echo quick');
    await sleep(1000);
    const sixth = await background('echo sixth');
    check('5a five ended, never polled jobs leave room for a sixth', !!sixth.jobId, sixth.text);
    await sleep(500);
    // A record without a start identity: the job was gone before the server could read it.
    const jobs = join(root, '.nord', 'state', 'shell-jobs');
    for (let i = 0; i < 5; i++) {
      const jobId = `0000000${i}`;
      mkdirSync(join(jobs, jobId), { recursive: true });
      writeFileSync(join(jobs, jobId, 'meta.json'), JSON.stringify({ jobId, command: 'x', cwd: root, pid: 999999999, startIdentity: null, startedAt: new Date().toISOString(), readOffset: 0, status: 'running' }));
    }
    const after = await background('echo after');
    check('5b a dead job without a start identity is not running', !!after.jobId, after.text);
    await sleep(500);
    for (let i = 0; i < 5; i++) await background('sleep 45');
    const full = await bash('echo full', { run_in_background: true });
    check('5c five live jobs still fill the limit', failed(full) && /limit reached \(5\/5\)/.test(full.text), full.text);
  });

  // ── 6: cancelling a call, or ending the server, ends the command ──────────────────────────────
  const slow = 'echo up > started; sleep 3; echo ran > marker';
  const until = async (file) => { for (let i = 0; i < 100 && !existsSync(file); i++) await sleep(50); return existsSync(file); };
  await withServer(async ({ root, start, send, bash }) => {
    const r = start('Bash', { command: slow });
    await until(join(root, 'started'));
    send({ method: 'notifications/cancelled', params: { requestId: r.id, reason: 'test' } });
    await sleep(4000);
    check('6a a cancelled command is ended', existsSync(join(root, 'started')) && !existsSync(join(root, 'marker')), 'marker written');
    const next = await bash('echo next');
    check('6b the server answers the next call', ran(next, 'next'), next.text);
    const moving = start('Bash', { command: 'cd sub && echo up > ../moved && sleep 3' });
    await until(join(root, 'moved'));
    send({ method: 'notifications/cancelled', params: { requestId: moving.id, reason: 'test' } });
    await sleep(500);
    const where = await bash('pwd');
    check('6g a cancelled cd does not move the session', ran(where, root), where.text);
  });
  for (const [name, stop] of [
    ['6c closing stdin', (child) => child.stdin.end()],
    ['6d SIGTERM to the server', (child) => child.kill('SIGTERM')],
    ['6e SIGINT to the server', (child) => child.kill('SIGINT')],
    // No SIGHUP case: it does not end the server (the LSP client's handler takes the signal).
  ]) {
    await withServer(async ({ root, child, exited, start, background }) => {
      const job = await background('sleep 3; echo ran > survivor');
      start('Bash', { command: slow });
      await until(join(root, 'started'));
      stop(child);
      await exited;
      await sleep(4000);
      check(`${name} ends the running command`, existsSync(join(root, 'started')) && !existsSync(join(root, 'marker')), 'marker written');
      check(`${name} leaves the background job alone`, !!job.jobId && existsSync(join(root, 'survivor')), job.text);
    });
  }
  // Closing the server aborts its open calls, which already sends SIGTERM. Only a server that waits
  // for the SIGKILL too ends a command that ignores it.
  await withServer(async ({ root, child, exited, start }) => {
    start('Bash', { command: `trap '' TERM; ${slow}` });
    await until(join(root, 'started'));
    child.stdin.end();
    await exited;
    await sleep(4000);
    check('6h a server that ends kills a command that ignores SIGTERM', existsSync(join(root, 'started')) && !existsSync(join(root, 'marker')), 'marker written');
  });

  // ── 7: a parallel call does not undo another call's cd ────────────────────────────────────────
  await withServer(async ({ root, bash }) => {
    const long = bash('sleep 2; pwd');
    await sleep(500);
    await bash('cd sub');
    const l = await long;
    const next = await bash('pwd');
    check('7a the cd of a parallel call survives a longer call', ran(next, join(root, 'sub')), l.text + next.text);
    check('7b the longer call claims no directory change', !l.text.includes('[cwd:'), l.text);
  });

  // ── 8: truncation uses its budget and counts what it drops ────────────────────────────────────
  const BUDGET = 30_000;
  const cut = (r) => {
    const m = /^([\s\S]*)\n\.\.\. \[(\d+) bytes elided of (\d+) total\] \.\.\.\n([\s\S]*)$/.exec(stdout(r));
    if (!m) return null;
    const [, head, elided, total, tail] = m;
    return { head, tail, elided: Number(elided), total: Number(total), shown: Buffer.byteLength(head) + Buffer.byteLength(tail) };
  };
  await withServer(async ({ bash }) => {
    const long = cut(await bash("echo header; head -c 50000 /dev/zero | tr '\\0' a; echo; head -c 27000 /dev/zero | tr '\\0' b; echo; echo '1 failed'"));
    check('8a two very long lines do not cost the budget', !!long && long.shown >= BUDGET - 100 && long.head.startsWith('header\n') && long.tail.endsWith('1 failed\n'), long && { shown: long.shown, elided: long.elided });
    check('8b the elided count is what is missing', !!long && long.total === 77018&& long.elided + long.shown === long.total, long && { total: long.total, elided: long.elided, shown: long.shown });
    const lines = cut(await bash('seq 1 20000'));
    const head = lines?.head.split('\n') ?? [];
    const tail = lines?.tail.trimEnd().split('\n') ?? [];
    check('8c short lines are still cut at line boundaries', !!lines && head.every((l, i) => l === String(i + 1)) && tail.every((l, i) => l === String(20000 - tail.length + 1 + i)), lines && [head.at(-1), tail[0]]);
    check('8d and counted exactly', !!lines && lines.elided + lines.shown === lines.total, lines && { total: lines.total, elided: lines.elided, shown: lines.shown });
    const wide = await bash(`python3 -I -c 'print("x" + "\\u20ac" * 40000)'`);
    const w = cut(wide);
    check('8e a cut inside a line does not split a character', !!w && !stdout(wide).includes('\uFFFD') && w.elided + w.shown === w.total, w ? { elided: w.elided, shown: w.shown, total: w.total } : wide.text);
  });

  // ── 9: the cap on a job's log holds ───────────────────────────────────────────────────────────
  const CAP = 8 * 1024 * 1024;
  await withServer(async ({ root, call, background, settle }) => {
    const logOf = (jobId) => join(root, '.nord', 'state', 'shell-jobs', jobId, 'output.log');
    const job = await background("head -c 20000000 /dev/zero | tr '\\0' x; echo; echo END; sleep 4; echo LATE");
    await sleep(2500);
    const size = statSync(logOf(job.jobId)).size;
    check('9a a log nobody polls stays under the cap', size <= CAP, size);
    const first = await call('BashOutput', { bash_id: job.jobId });
    check('9b the newest output survives the cap, and the answer says so', first.text.includes('older output was not retained') && /x\nEND\n$/.test(first.text), first.text.slice(0, 120) + first.text.slice(-60));
    const last = await settle(job.jobId);
    check('9c the next poll carries only what came after', last.seen === 'LATE\n', last.seen.slice(0, 120));

    const done = await background('echo small');
    await sleep(1000);
    truncateSync(logOf(done.jobId), 3 * 1024 ** 3); // sparse: no disk is used
    const huge = await call('BashOutput', { bash_id: done.jobId });
    check('9d a log past 2 GiB can still be read', !huge.isError && /Status: exited/.test(huge.text) && statSync(logOf(done.jobId)).size <= CAP, huge.text.slice(0, 200));
  });
} catch (e) {
  console.error(`bash-exit-status: could not run: ${e?.stack ?? e}`);
  process.exit(2);
} finally {
  killStrays();
  rmSync(base, { recursive: true, force: true });
}

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
