/**
 * Shell tools: Bash, BashOutput, KillShell.
 *
 * This tool exists to be usable as the ONLY shell — the native Bash tool is
 * withdrawn from the agents that use it. The previous implementation was a
 * `promisify(exec)` one-liner with three measured defects, each fixed here:
 *
 *   1. Output above exec's 1 MB maxBuffer was LOST, not truncated
 *      ("Error: stdout maxBuffer length exceeded", 39 chars back).
 *      → spawn + a bounded head/tail collector, so size is irrelevant.
 *   2. The timeout killed only the direct shell; a backgrounded grandchild
 *      survived as an orphan (verified with a positive control).
 *      → detached:true makes the child a process-group leader, which is what
 *        lets gracefulKill's process.kill(-pid) reach the whole tree.
 *   3. On a non-zero exit, stdout was dropped and the exit code never reported
 *      (only e.message, which carries stderr).
 *      → both streams and `Exit code: N` are rendered on every path. This is
 *        the one that mattered most: the gate-loop's verdict IS the exit code,
 *        and test runners write their result to stdout.
 *
 * Parameter names follow the NATIVE Bash tool (`command`, `timeout`,
 * `run_in_background`) rather than this repo's snake_case, because the tool's
 * contract is "be the native shell": src/hooks/bridge.ts reads `command` and
 * `run_in_background` literally, src/hud/transcript.ts reads `command`, and
 * every model has strong priors for those names. The old PascalCase
 * `CommandLine`/`Cwd` appeared nowhere outside this file.
 *
 * `schema` must stay a Zod RAW SHAPE — not z.object(...). Both the standalone
 * server (zodToJsonSchema) and the in-process SDK server (tool()) read it
 * directly; shipping a raw `inputSchema` here once took down all 55 tools.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, closeSync, constants, realpathSync, rmSync, statSync } from 'node:fs';
import type { Socket } from 'node:net';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '../../tools/types.js';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { gracefulKill, isProcessAlive, getProcessStartIdentity, isProcessIdentityLive } from '../../platform/process-utils.js';
import { validateShellCommand } from '../../lib/shell-safety.js';
import {
  createStreamCollector,
  DEFAULT_STDERR_MAX_BYTES,
  DEFAULT_STDOUT_MAX_BYTES,
} from '../../lib/truncate-output.js';
import {
  countRunningJobs,
  createJobDir,
  jobDir,
  jobExitPath,
  isValidJobId,
  newShellJobId,
  openJobLog,
  pruneShellJobs,
  readJobRecord,
  readNewOutput,
  reconcileJob,
  watchJobLogs,
  writeJobRecord,
  type ShellJobRecord,
} from '../../lib/shell-jobs.js';

// 2 min was short enough to kill work that was going fine. The case that moved it:
// a `git commit` in a repo whose pre-commit hook runs the full test gate (~3 min)
// was killed at 120_000 with exit 124, mid-commit — and a caller who did not know
// the hook was there reads that as the commit failing, not as the timeout firing.
// Anything gate-shaped (a test suite, a build, a hook that runs either) sits in
// exactly this band. MAX is unchanged, so a caller who knows better still passes one.
export const DEFAULT_TIMEOUT_MS = 300_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MIN_TIMEOUT_MS = 1_000;

const DEFAULT_MAX_BACKGROUND_JOBS = 5;
const IS_WINDOWS = process.platform === 'win32';

/** Working directory carried between calls, like the native tool. */
let sessionCwd: string | null = null;

export function _clampTimeout(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(ms)));
}

const text = (s: string, isError = false) => ({
  content: [{ type: 'text' as const, text: s }],
  ...(isError ? { isError: true } : {}),
});

/** Single-quote a path for safe interpolation into the shell prelude. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Resolve a per-call cwd inside the worktree.
 *
 * validateWorkingDirectory cannot do this: it always returns the git top level
 * (and rejects a path whose top level differs), so handing it a subdirectory
 * silently yields the root. It is used for the trusted root only; containment
 * of the subdirectory is checked here.
 */
function resolveUnderRoot(root: string, candidate: string): string {
  const real = realpathSync(resolvePath(root, candidate));
  if (!statSync(real).isDirectory()) throw new Error(`not a directory: ${candidate}`);
  const rel = relative(realpathSync(root), real);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new OutsideRootError(real, `cwd '${candidate}' is outside the worktree root '${root}'`);
  }
  return real;
}

/**
 * The one failure of resolveUnderRoot that the caller reports instead of swallowing:
 * the directory exists but lies outside the worktree root. It carries the resolved path.
 * Every other failure (missing directory, not a directory) stays what it was.
 */
class OutsideRootError extends Error {
  constructor(readonly target: string, message: string) {
    super(message);
  }
}

/** Exit code of a command that never started (bash: "cannot execute"). Never 0. */
const START_FAILED_EXIT = 126;

/** False for a directory that is gone or cannot be entered: a spawn there fails. */
function canEnter(dir: string): boolean {
  try {
    accessSync(dir, constants.X_OK);
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Prelude prepended to every foreground command.
 *
 * Prepended, never appended: an appended trailer would land inside a trailing
 * heredoc or line continuation and break the user's command. The cost is that
 * bash's own `line N:` diagnostics are offset by two lines.
 */
function foregroundPrelude(): string {
  return `__nord_r() { printf '%s' "$PWD" >&3 2>/dev/null; }\ntrap __nord_r EXIT\n`;
}

/**
 * The shell around a background command, which arrives as `$1` and runs in a shell of its own.
 *
 * Two shells, because the exit status has to be written by a process the command cannot take over:
 * an own `trap … EXIT` replaced a prelude trap and `exec` skipped it (both read as 'killed'). The
 * signal traps matter as much — without them a shell stopped by SIGTERM (KillShell, the memory
 * limit's scope stop) ran its EXIT trap with the status of the last finished command, mostly 0.
 * Nothing runs under SIGKILL, so a missing exit file still means "killed".
 *
 * The outer shell's stderr goes nowhere: it would only add bash's "Terminated …" job messages.
 */
function backgroundScript(exitPath: string): string {
  return [
    `__nord_r() { __rc=$?; printf '%s' "$__rc" > ${shq(exitPath)} 2>/dev/null; }`,
    'trap __nord_r EXIT',
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    'exec 3>&2 2>/dev/null',
    '/bin/bash -c -- "$1" 2>&3 3>&-',
    'exit $?',
  ].join('\n');
}


/** What the next answer says about the limit: a change of its state, or a setting that cannot be used. */
const limitNotices: string[] = [];
function takeLimitNotice(): string | null {
  return limitNotices.splice(0).join('\n') || null;
}

/**
 * Memory limit of one command: the command runs in its own transient systemd scope.
 * MemoryMax alone does not kill, it swaps out; MemorySwapMax is the half that kills
 * (vault audits/2026-08-25-memorymax-toetet-nicht-ohne-swapmax). --expand-environment=no: systemd-run would
 * otherwise turn `$$` into `$` and drop `${VAR}` in the command. --collect: a killed scope would stay "failed".
 * -q: no "Running as unit" line on stderr.
 */
const MEMORY_MAX = sizeFromEnv('NORD_SHELL_MEMORY_MAX', '6G');
const SWAP_MAX = sizeFromEnv('NORD_SHELL_SWAP_MAX', '2G');
const SCOPE_ARGS = ['--user', '--scope', '--collect', '-q', '--expand-environment=no', '--description=nord shell (memory limit)', '-p', `MemoryMax=${MEMORY_MAX}`, '-p', `MemorySwapMax=${SWAP_MAX}`, '--'];

/** systemd refuses a size like `8GB` or `8g`, and then no command had a limit at all: the default holds instead. */
function sizeFromEnv(name: string, fallback: string): string {
  const value = process.env[name];
  if (!value || /^(\d+(\.\d+)?[KMGT%]?|infinity)$/.test(value)) return value || fallback;
  limitNotices.push(`[memory limit: ${name}=${value} is no size systemd knows (write 8G, not 8GB); ${fallback} holds]`);
  return fallback;
}

/**
 * How long a scope may take to start, and how long no command tries again after one did not. A healthy manager
 * needed up to 0.6 s on the loaded machine (2026-12-25), and giving up too early costs the limit for a minute.
 */
const SCOPE_START_MS = 3000;
const SCOPE_RETRY_MS = 60_000;
let scopeRetryAt = 0;
let scopeWorks = true;

function reportScope(works: boolean, reason = ''): void {
  if (!works) scopeRetryAt = Date.now() + SCOPE_RETRY_MS;
  if (works === scopeWorks) return;
  scopeWorks = works;
  limitNotices.push(works
    ? '[memory limit: on again]'
    : `[memory limit: off — systemd-run --user does not start a scope here (${reason}); commands run without a limit until it does]`);
}

/** Where a command's output goes: to pipes (foreground, fd 3 carries $PWD back), or to the log of a job. */
type Output = 'pipe' | number;

/** `/bin/bash -c …bashArgs` without a limit. */
function startPlain(bashArgs: string[], cwd: string, out: Output): ChildProcess {
  return spawn('/bin/bash', ['-c', ...bashArgs], {
    cwd,
    windowsHide: true,
    stdio: out === 'pipe' ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', out, out],
    // Process-group leader — the single line that makes the timeout able to reach grandchildren.
    detached: true,
  });
}

/** What gives up a start that is under way, and whether the server ends: then nothing starts any more. */
const starting = new Set<() => void>();
let ending = false;

/**
 * The same in its scope, or null when no scope starts: then nothing of the command has run.
 *
 * systemd-run can hang on a user manager that no longer answers (2026-12-25: 5 s per call in every session), and a
 * probe before the command says nothing about the start after it. So the start is its own probe: in the scope a
 * first shell reports on fd 4 and waits there. Only the answer lets it become the command. It is started with -p,
 * so that $BASH_ENV runs in the command's own shell only, and an exported xtrace has nothing to write here.
 */
function startInScope(bashArgs: string[], cwd: string, out: Output, signal?: AbortSignal): Promise<ChildProcess | null> {
  const stopped = (): boolean => ending || !!signal?.aborted;
  const notRun = (): Error => new Error('the call was cancelled before the command started');
  if (stopped()) return Promise.reject(notRun());
  if (Date.now() < scopeRetryAt) return Promise.resolve(null);
  return new Promise((resolveStart, reject) => {
    // A job's stderr is a pipe up to here, so that what systemd-run says does not end in the job's log.
    const gate = `printf r >&4; read -r -u 4 || exit; exec ${out === 'pipe' ? '' : '2>&1 '}4>&-; exec /bin/bash -c "$@"`;
    const child = spawn('systemd-run', [...SCOPE_ARGS, '/bin/bash', '-p', '-c', gate, 'bash', ...bashArgs], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', out, 'pipe', out === 'pipe' ? 'pipe' : 'ignore', 'pipe'],
      detached: true,
    });
    const go = child.stdio[4] as Socket;
    let said = '';
    const hear = (b: Buffer): void => { said += b; };
    const settle = (started: boolean, reason?: string): void => {
      clearTimeout(timer);
      clearImmediate(late);
      starting.delete(giveUp);
      signal?.removeEventListener('abort', giveUp);
      child.off('close', onClose);
      child.stderr?.off('data', hear);
      if (started && !stopped()) {
        reportScope(true);
        child.stderr?.pause(); // the caller listens from here on, and resumes it
        go.end('\n');
        resolveStart(child);
        return;
      }
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      for (const stream of child.stdio) stream?.destroy();
      if (stopped()) return reject(notRun());
      if (reason) reportScope(false, reason);
      resolveStart(null);
    };
    const onClose = (): void => settle(false, said.trim().split('\n')[0] || 'it ended at once');
    const giveUp = (): void => settle(false);
    // A server that was busy for so long finds its timer due before it reads the answer that is already there: read first.
    let late: NodeJS.Immediate | undefined;
    const timer = setTimeout(() => {
      late = setImmediate(() => settle(false, `no answer within ${SCOPE_START_MS} ms`));
    }, SCOPE_START_MS);
    starting.add(giveUp);
    signal?.addEventListener('abort', giveUp, { once: true });
    child.once('close', onClose);
    // A working directory that cannot be entered fails here too, and that says nothing about scopes.
    child.once('error', (err) => settle(false, canEnter(cwd) ? err.message : undefined));
    child.on('error', () => undefined);
    child.stderr?.on('data', hear);
    go?.on('error', () => undefined);
    go?.once('data', () => settle(true));
  });
}

interface ForegroundResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: ReturnType<ReturnType<typeof createStreamCollector>['result']>;
  stderr: ReturnType<ReturnType<typeof createStreamCollector>['result']>;
  reportedCwd: string | null;
  timedOut: boolean;
  startFailed: boolean;
  memNotice: string | null;
}

/** Process groups of foreground commands that are still running. Background jobs are not listed. */
const foreground = new Set<number>();

/** For a server that ends: a foreground command has nobody left to answer to, or to time it out. */
export async function killForegroundCommands(): Promise<void> {
  ending = true;
  for (const giveUp of starting) giveUp();
  await Promise.all([...foreground].map((pid) => gracefulKill(pid, 2000)));
}

async function runForeground(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ForegroundResult> {
  const bashArgs = [foregroundPrelude() + command];
  const scoped = IS_WINDOWS ? null : await startInScope(bashArgs, cwd, 'pipe', signal);
  return new Promise((resolveRun) => {
    // Started and listened to in one go: a failed spawn emits its 'error' before any awaiting code runs again.
    const child = IS_WINDOWS
      ? spawn('cmd.exe', ['/c', command], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : scoped ?? startPlain(bashArgs, cwd, 'pipe');
    const memNotice = takeLimitNotice();

    const stdout = createStreamCollector({ maxBytes: DEFAULT_STDOUT_MAX_BYTES });
    const stderr = createStreamCollector({ maxBytes: DEFAULT_STDERR_MAX_BYTES });
    const cwdChunks: Buffer[] = [];
    let timedOut = false;
    let startFailed = false;
    let settled = false;

    child.stdout?.on('data', (b: Buffer) => stdout.push(b));
    child.stderr?.on('data', (b: Buffer) => stderr.push(b));
    child.stderr?.resume();
    const side = child.stdio[3];
    if (side && typeof (side as NodeJS.ReadableStream).on === 'function') {
      (side as NodeJS.ReadableStream).on('data', (b: Buffer) => cwdChunks.push(b));
    }

    const pid = child.pid;
    if (pid) foreground.add(pid);
    let killing = false;
    // The pid stays listed until the kill is through: the leader can be gone before its group is.
    const kill = (): void => {
      if (!pid) return;
      killing = true;
      void gracefulKill(pid, 2000).finally(() => foreground.delete(pid));
    };
    if (signal?.aborted) kill();
    else signal?.addEventListener('abort', kill, { once: true });
    /** The command is over: a later cancel or shutdown leaves what it backgrounded alone. */
    const release = (): void => {
      signal?.removeEventListener('abort', kill);
      if (pid && !killing) foreground.delete(pid);
    };

    const finish = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      release();
      const reported = Buffer.concat(cwdChunks).toString('utf8').trim();
      resolveRun({
        code,
        signal: exitSignal,
        stdout: stdout.result(),
        stderr: stderr.result(),
        reportedCwd: reported || null,
        timedOut,
        startFailed,
        memNotice,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);

    // 'close' waits for every stdio pipe to drain, which is what we want — but a
    // backgrounded grandchild can hold the pipe open forever. Fall back to the
    // exit code a short while after 'exit' rather than hanging past our timeout.
    let drainTimer: NodeJS.Timeout = setTimeout(() => undefined, 0);
    child.on('exit', (code, signal) => {
      // The command is over; only its output is still being drained, and that is no timeout.
      clearTimeout(timer);
      clearTimeout(drainTimer);
      release();
      drainTimer = setTimeout(() => finish(code, signal), 2000);
    });
    child.on('close', (code, signal) => finish(code, signal));
    child.on('error', (err) => {
      stderr.push(Buffer.from(`failed to start command: ${err.message}\n`));
      startFailed = true;
      finish(null, null);
    });
  });
}

function renderForeground(
  result: ForegroundResult,
  timeoutMs: number,
  warning: string | null,
  cwdChanged: string | null,
  cwdDiscarded: string | null,
): { rendered: string; isError: boolean } {
  const lines: string[] = [];
  if (warning) lines.push(`[safety] ${warning}`);

  const exitCode = result.startFailed
    ? START_FAILED_EXIT
    : result.timedOut ? 124 : (result.code ?? (result.signal ? 137 : 0));
  // Literal form matches /exit code: [1-9]/i in src/openclaw/signal.ts, so a
  // failing command is classified as failed there without extra plumbing.
  lines.push(`Exit code: ${exitCode}`);
  if (result.timedOut) lines.push(`[timed out after ${timeoutMs} ms — process group killed]`);
  if (result.signal && !result.timedOut) lines.push(`[terminated by signal ${result.signal}]`);
  if (result.memNotice) lines.push(result.memNotice);
  if (cwdChanged) lines.push(`[cwd: ${cwdChanged}]`);
  // Must not read "exit code: N": signal.ts classifies /exit code: [1-9]/i as a failure.
  if (cwdDiscarded) lines.push(`[cd discarded: ${cwdDiscarded}]`);

  lines.push('--- stdout ---');
  lines.push(result.stdout.text.length ? result.stdout.text : '(empty)');
  if (result.stderr.text.length) {
    lines.push('--- stderr ---');
    lines.push(result.stderr.text);
  }

  return { rendered: lines.join('\n'), isError: result.timedOut || exitCode !== 0 };
}

export const bashTool: ToolDefinition<{
  command: z.ZodString;
  timeout: z.ZodOptional<z.ZodNumber>;
  run_in_background: z.ZodOptional<z.ZodBoolean>;
  cwd: z.ZodOptional<z.ZodString>;
}> = {
  name: 'Bash',
  description:
    'Run a bash command. Returns the exit code plus stdout and stderr on success and failure alike. A cd inside the worktree persists between calls; a cd outside it is discarded and reported.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  schema: {
    command: z.string().describe('The bash command to run.'),
    timeout: z
      .number()
      .int()
      .describe('Timeout in milliseconds (default 300000, max 600000). On timeout the whole process group is killed and partial output is returned.')
      .optional(),
    run_in_background: z
      .boolean()
      .describe('Run detached and return a bash_id immediately. Poll with BashOutput, stop with KillShell.')
      .optional(),
    cwd: z
      .string()
      .describe('Directory for this call only. Otherwise the directory persists from the previous call, inside the worktree.')
      .optional(),
  },

  async handler(args, extra): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const command = String(args?.command ?? '').trim();
    if (!command) return text('command is required.', true);

    const safety = validateShellCommand(command);
    if (safety.verdict === 'deny') {
      return text(
        `Blocked by shell safety policy: ${safety.reason}\nRule: ${safety.rule}\nNo command was executed.`,
        true,
      );
    }
    const warning = safety.verdict === 'warn' ? `${safety.reason} (rule: ${safety.rule})` : null;

    let root: string;
    try {
      root = validateWorkingDirectory();
    } catch (error) {
      return text(`Could not resolve the worktree root: ${error instanceof Error ? error.message : String(error)}`, true);
    }

    let cwd: string;
    try {
      cwd = args?.cwd ? resolveUnderRoot(root, args.cwd) : (sessionCwd ?? root);
    } catch (error) {
      return text(error instanceof Error ? error.message : String(error), true);
    }

    // The remembered directory can vanish under us. Running the command somewhere else would be
    // worse than not running it, so say so once and fall back to the root.
    if (!args?.cwd && sessionCwd && !canEnter(sessionCwd)) {
      const lost = sessionCwd;
      sessionCwd = null;
      return text(
        [
          `Exit code: ${START_FAILED_EXIT}`,
          `[cwd: ${root}]`,
          '--- stdout ---',
          '(empty)',
          '--- stderr ---',
          `failed to start command: the working directory ${lost} is gone or cannot be entered. The command was not run; the next call starts in ${root}.`,
        ].join('\n'),
        true,
      );
    }

    const timeoutMs = _clampTimeout(args?.timeout);

    if (args?.run_in_background === true) {
      return startBackground(command, cwd, root, warning);
    }

    try {
      const result = await runForeground(command, cwd, timeoutMs, extra?.signal);

      // An explicit `cwd` argument scopes the whole call, so the reported $PWD
      // must not leak into the persisted session directory — otherwise a
      // one-off `cwd:"other"` silently relocates every later call.
      let cwdChanged: string | null = null;
      let cwdDiscarded: string | null = null;
      // Nor does a cancelled call move it: the caller never sees the answer that would say so.
      if (!args?.cwd && !result.timedOut && !extra?.signal?.aborted && result.reportedCwd) {
        try {
          const resolved = resolveUnderRoot(root, result.reportedCwd);
          // Against where this call started, not where the session stands now: a parallel call
          // may have moved on, and a command that did not cd must not move it back.
          if (resolved !== cwd) {
            sessionCwd = resolved;
            cwdChanged = resolved;
          }
        } catch (error) {
          // A command writing to fd 3 itself, or cd-ing outside the worktree:
          // keep the previous directory rather than trusting the report.
          // Only the cd that ended outside the root is said out loud (d-54 B-plus);
          // garbage on fd 3 and a deleted directory stay silent as before.
          // ponytail: only the final directory counts, so a cd out and back in one call stays
          // silent. No notice for an explicit `cwd` argument, a background call, a timeout, or a
          // command with its own EXIT trap or `exec` (no $PWD reaches fd 3). Upgrade path: report
          // from the prelude instead of the final $PWD if one of these shows up in practice.
          if (error instanceof OutsideRootError) {
            cwdDiscarded = `${error.target} is outside the worktree root ${root}; the next call starts in ${sessionCwd ?? root}`;
          }
        }
      }

      const { rendered, isError } = renderForeground(result, timeoutMs, warning, cwdChanged, cwdDiscarded);
      return text(rendered, isError);
    } catch (error) {
      return text(`Error running command: ${error instanceof Error ? error.message : String(error)}`, true);
    }
  },
};

async function startBackground(
  command: string,
  cwd: string,
  root: string,
  warning: string | null,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (IS_WINDOWS) return text('run_in_background is not supported on Windows.', true);

  pruneShellJobs(root);
  const limit = Number(process.env.NORD_MAX_BACKGROUND_TASKS) || DEFAULT_MAX_BACKGROUND_JOBS;
  const running = await countRunningJobs(root);
  if (running >= limit) {
    return text(`Background limit reached (${running}/${limit}). Stop one with KillShell or wait.`, true);
  }

  const jobId = newShellJobId();
  createJobDir(jobId, root);
  const exitPath = jobExitPath(jobId, root);
  const logFd = openJobLog(jobId, root);

  try {
    // The kernel writes the child's output straight into the log, so it keeps
    // accumulating even if this MCP server is restarted mid-job.
    const bashArgs = [backgroundScript(exitPath), 'bash', command];
    const child = (await startInScope(bashArgs, cwd, logFd)) ?? startPlain(bashArgs, cwd, logFd);
    child.stderr?.destroy(); // only systemd-run spoke there
    // Without a listener a failed spawn is an unhandled 'error' event and ends the whole server.
    const spawnError = new Promise<Error>((report) => child.on('error', report));
    child.unref();

    const pid = child.pid ?? 0;
    if (!pid) {
      const error = await spawnError;
      rmSync(jobDir(jobId, root), { recursive: true, force: true });
      return text(`Could not start the background command: ${error.message}`, true);
    }

    const record: ShellJobRecord = {
      jobId,
      command,
      cwd,
      pid,
      startIdentity: await getProcessStartIdentity(pid),
      startedAt: new Date().toISOString(),
      readOffset: 0,
      status: 'running',
    };
    writeJobRecord(record, root);
    watchJobLogs(root);

    const lines = [];
    if (warning) lines.push(`[safety] ${warning}`);
    const memNotice = takeLimitNotice();
    if (memNotice) lines.push(memNotice);
    lines.push('Started in background.');
    lines.push(`bash_id: ${jobId}`);
    lines.push(`pid: ${pid}`);
    lines.push(`Poll with BashOutput(bash_id="${jobId}"), stop with KillShell(shell_id="${jobId}").`);
    return text(lines.join('\n'));
  } finally {
    closeSync(logFd);
  }
}

export const bashOutputTool: ToolDefinition<{ bash_id: z.ZodString }> = {
  name: 'BashOutput',
  description: 'Read new output from a background command started by Bash. Each call returns only what arrived since the previous call.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  schema: { bash_id: z.string().describe('The bash_id returned when the command was started.') },

  async handler(args): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const root = validateWorkingDirectory();
    const bashId = String(args?.bash_id ?? '');
    // Checked separately from the lookup so a mistyped id is distinguishable
    // from an unknown one — and so a traversal attempt says what it was.
    if (!isValidJobId(bashId)) return text(`invalid job id: ${bashId}`, true);
    const record = readJobRecord(bashId, root);
    if (!record) return text(`No such background job: ${bashId}`, true);

    // A restarted server has no timer yet for the jobs it inherited.
    watchJobLogs(root);
    const reconciled = await reconcileJob(record, root);
    const { chunk, nextOffset, capped } = readNewOutput(reconciled, { maxBytes: DEFAULT_STDOUT_MAX_BYTES }, root);
    writeJobRecord({ ...reconciled, readOffset: nextOffset }, root);

    const lines = [`Status: ${reconciled.status}`];
    if (reconciled.exitCode !== undefined) lines.push(`Exit code: ${reconciled.exitCode}`);
    if (capped) lines.push('[log has reached its size cap; older output was not retained]');
    lines.push('--- new output ---');
    lines.push(chunk.text.length ? chunk.text : '(no new output)');

    const isError = reconciled.status === 'killed' || (reconciled.exitCode ?? 0) !== 0;
    return text(lines.join('\n'), isError);
  },
};

export const killShellTool: ToolDefinition<{ shell_id: z.ZodString }> = {
  name: 'KillShell',
  description: 'Stop a background command started by Bash, terminating its whole process group.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  schema: { shell_id: z.string().describe('The bash_id returned when the command was started.') },

  async handler(args): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const root = validateWorkingDirectory();
    const shellId = String(args?.shell_id ?? '');
    if (!isValidJobId(shellId)) return text(`invalid job id: ${shellId}`, true);
    const record = readJobRecord(shellId, root);
    if (!record) return text(`No such background job: ${shellId}`, true);

    const reconciled = await reconcileJob(record, root);
    if (reconciled.status !== 'running') {
      writeJobRecord(reconciled, root);
      return text(`Job ${reconciled.jobId} is already ${reconciled.status}.`);
    }

    // PID-reuse guard: never signal a pid whose start identity has changed.
    if (reconciled.startIdentity) {
      const liveness = await isProcessIdentityLive(reconciled.pid, reconciled.startIdentity);
      if (liveness === 'mismatch') {
        writeJobRecord({ ...reconciled, status: 'unknown' }, root);
        return text(`Refusing to signal pid ${reconciled.pid}: it no longer belongs to job ${reconciled.jobId}.`, true);
      }
    }

    const outcome = await gracefulKill(reconciled.pid, 3000);
    const after = await reconcileJob({ ...reconciled, status: 'running' }, root);
    const finalRecord: ShellJobRecord =
      after.status === 'running' && !isProcessAlive(reconciled.pid)
        ? { ...after, status: 'killed', endedAt: new Date().toISOString() }
        : after;
    writeJobRecord(finalRecord, root);

    return text(
      `Killed job ${finalRecord.jobId} (pid ${finalRecord.pid}): ${outcome}. Status: ${finalRecord.status}.`,
      outcome === 'failed',
    );
  },
};
