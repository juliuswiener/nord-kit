/**
 * Registry for background shell jobs.
 *
 * Deliberately NOT built on src/mcp/job-management.ts, whose JobStatus is hard
 * typed to provider 'codex' | 'gemini' and whose ALLOWED_SIGNALS excludes
 * SIGKILL by design. A shell that cannot stop a runaway process is not a
 * replacement for native Bash, so this registry owns its own lifecycle — but it
 * reuses the process primitives from src/platform/process-utils.ts rather than
 * adding a third hand-rolled process-group kill to the codebase.
 *
 * Restart-safe by construction, which matters because the MCP server is a child
 * of the session and may be restarted under a job:
 *   - the child writes straight to output.log via an inherited fd, so output
 *     keeps accumulating with no parent in the loop;
 *   - the exit code is written by a `trap … EXIT` inside the child, not by a
 *     parent 'close' handler;
 *   - liveness after a restart is re-derived from pid + start identity, so a
 *     recycled PID is reported as 'unknown' and never signalled.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWriteJsonSync } from './atomic-write.js';
import { getNordRoot } from './worktree-paths.js';
import { isProcessAlive, isProcessIdentityLive } from '../platform/process-utils.js';
import {
  createStreamCollector,
  DEFAULT_STDOUT_MAX_BYTES,
  type HeadTailLimits,
  type TruncatedOutput,
} from './truncate-output.js';

/** Job ids are short so a model can copy one without mangling it. */
const JOB_ID_RE = /^[0-9a-f]{8}$/;

/** Stop growing a log forever; a watcher left running for a day must not fill the disk. */
export const MAX_JOB_LOG_BYTES = 8 * 1024 * 1024;
const MAX_TERMINAL_JOBS = 50;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ShellJobStatus = 'running' | 'exited' | 'killed' | 'unknown';

export interface ShellJobRecord {
  jobId: string;
  command: string;
  cwd: string;
  pid: number;
  /** PID-reuse guard. null when the platform could not supply one. */
  startIdentity: string | null;
  startedAt: string;
  /** Byte offset already handed to the caller, so polls are incremental. */
  readOffset: number;
  status: ShellJobStatus;
  exitCode?: number;
  endedAt?: string;
}

export function getShellJobsDir(root?: string): string {
  return join(getNordRoot(root), 'state', 'shell-jobs');
}

export function newShellJobId(): string {
  return randomBytes(4).toString('hex');
}

/** Validated before any path join — the same defence findJobStatusFile applies. */
export function isValidJobId(jobId: string): boolean {
  return JOB_ID_RE.test(jobId);
}

function assertJobId(jobId: string): void {
  if (!isValidJobId(jobId)) throw new Error(`invalid job id: ${jobId}`);
}

export function jobDir(jobId: string, root?: string): string {
  assertJobId(jobId);
  return join(getShellJobsDir(root), jobId);
}

export const jobLogPath = (jobId: string, root?: string): string => join(jobDir(jobId, root), 'output.log');
export const jobExitPath = (jobId: string, root?: string): string => join(jobDir(jobId, root), 'exit');
export const jobMetaPath = (jobId: string, root?: string): string => join(jobDir(jobId, root), 'meta.json');

/**
 * A log holds whatever the command printed, keys as well, and lies in the project tree: only the
 * owner may read it, and git never lists it, whatever the project's own .gitignore says.
 */
export function createJobDir(jobId: string, root?: string): string {
  const dir = jobDir(jobId, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(getShellJobsDir(root), '.gitignore'), '*\n');
  return dir;
}

/** Open the log for append and hand the fd to the child as stdout and stderr. */
export function openJobLog(jobId: string, root?: string): number {
  return openSync(jobLogPath(jobId, root), 'a', 0o600);
}

export function writeJobRecord(rec: ShellJobRecord, root?: string): void {
  atomicWriteJsonSync(jobMetaPath(rec.jobId, root), rec);
}

export function readJobRecord(jobId: string, root?: string): ShellJobRecord | null {
  try {
    const raw = readFileSync(jobMetaPath(jobId, root), 'utf8');
    const parsed = JSON.parse(raw) as ShellJobRecord;
    return parsed && typeof parsed.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

export function listJobRecords(root?: string): ShellJobRecord[] {
  const dir = getShellJobsDir(root);
  if (!existsSync(dir)) return [];
  const records: ShellJobRecord[] = [];
  for (const entry of readdirSync(dir)) {
    if (!JOB_ID_RE.test(entry)) continue;
    const rec = readJobRecord(entry, root);
    if (rec) records.push(rec);
  }
  return records;
}

/**
 * Jobs that are still running now. A record only learns that its job ended when somebody
 * reconciles it, so without doing that here five never-polled jobs blocked the limit for good.
 */
export async function countRunningJobs(root?: string): Promise<number> {
  let running = 0;
  for (const rec of listJobRecords(root)) {
    if (rec.status !== 'running') continue;
    const now = await reconcileJob(rec, root);
    if (now.status === 'running') {
      running++;
      continue;
    }
    // A poll may have moved the cursor while we were looking; do not move it back.
    writeJobRecord({ ...now, readOffset: readJobRecord(rec.jobId, root)?.readOffset ?? now.readOffset }, root);
  }
  return running;
}

/**
 * Re-derive a job's real state from the filesystem and the process table.
 *
 * The 'dead + no exit file' case is what makes a SIGKILLed job distinguishable
 * from one that exited on its own: the EXIT trap cannot run under SIGKILL, so
 * the missing file IS the signal.
 */
export async function reconcileJob(rec: ShellJobRecord, root?: string): Promise<ShellJobRecord> {
  if (rec.status !== 'running') return rec;

  // No start identity: the job may have ended before it could be read. A dead pid is dead.
  const liveness = rec.startIdentity
    ? await isProcessIdentityLive(rec.pid, rec.startIdentity)
    : isProcessAlive(rec.pid) ? ('unknown' as const) : ('dead' as const);

  if (liveness === 'live') return rec;
  if (liveness === 'unknown') return rec; // retry on the next poll rather than guess
  if (liveness === 'mismatch') {
    return { ...rec, status: 'unknown', endedAt: new Date().toISOString() };
  }

  const exitFile = jobExitPath(rec.jobId, root);
  if (existsSync(exitFile)) {
    const code = Number.parseInt(readFileSync(exitFile, 'utf8').trim(), 10);
    return {
      ...rec,
      status: 'exited',
      exitCode: Number.isFinite(code) ? code : undefined,
      endedAt: new Date().toISOString(),
    };
  }
  return { ...rec, status: 'killed', endedAt: new Date().toISOString() };
}

/** How many bytes the cap has removed from the front of the log so far. */
const droppedPath = (jobId: string, root?: string): string => join(jobDir(jobId, root), 'dropped');

function droppedBytes(jobId: string, root?: string): number {
  try {
    return Number(readFileSync(droppedPath(jobId, root), 'utf8')) || 0;
  } catch {
    return 0;
  }
}

/**
 * Cut a log above MAX_JOB_LOG_BYTES down to its newest half. The job keeps writing: its fd is in
 * append mode, so it continues at the new end. The record's readOffset counts in the whole stream,
 * which is why the trim only records what it removed and never rewrites a record.
 *
 * ponytail: what the job writes between the read and the truncate is lost, and between two rounds a
 * fast writer overshoots the cap. A pipe through a capping process is the way out if that matters.
 */
export function capJobLog(jobId: string, root?: string): void {
  const logPath = jobLogPath(jobId, root);
  try {
    const size = statSync(logPath).size;
    if (size <= MAX_JOB_LOG_BYTES) return;
    const newest = Buffer.alloc(MAX_JOB_LOG_BYTES / 2);
    const fd = openSync(logPath, 'r');
    let kept = 0;
    try {
      kept = readSync(fd, newest, 0, newest.length, size - newest.length);
    } finally {
      closeSync(fd);
    }
    truncateSync(logPath, 0);
    appendFileSync(logPath, newest.subarray(0, kept));
    writeFileSync(droppedPath(jobId, root), String(droppedBytes(jobId, root) + size - kept));
  } catch {
    // No log yet, or the disk refused: the next round tries again. Never take the server down.
  }
}

let logWatch: NodeJS.Timeout | undefined;

/** Hold the cap while jobs write, not only when somebody polls. One timer per server. */
export function watchJobLogs(root?: string): void {
  logWatch ??= setInterval(() => {
    for (const rec of listJobRecords(root)) capJobLog(rec.jobId, root);
  }, 1000).unref();
}

/**
 * Read whatever arrived since the last poll, truncated to the budget.
 *
 * Note the single shared cursor: two concurrent pollers of the same job split
 * the output between them rather than each seeing all of it.
 */
export function readNewOutput(
  rec: ShellJobRecord,
  limits: HeadTailLimits = { maxBytes: DEFAULT_STDOUT_MAX_BYTES },
  root?: string,
): { chunk: TruncatedOutput; nextOffset: number; capped: boolean } {
  const logPath = jobLogPath(rec.jobId, root);
  const collector = createStreamCollector(limits);

  if (!existsSync(logPath)) {
    return { chunk: collector.result(), nextOffset: rec.readOffset, capped: false };
  }

  capJobLog(rec.jobId, root);
  const dropped = droppedBytes(rec.jobId, root);
  const capped = dropped > 0;
  const size = statSync(logPath).size;
  // readOffset and nextOffset count in the whole stream; `from` is the position in the file.
  const from = Math.min(Math.max(rec.readOffset - dropped, 0), size);
  if (size <= from) {
    return { chunk: collector.result(), nextOffset: dropped + from, capped };
  }

  const fullBuffer = readFileSync(logPath);
  collector.push(fullBuffer.subarray(from, size));
  return { chunk: collector.result(), nextOffset: dropped + size, capped };
}

/** Drop terminal jobs that are old or in excess, so the directory stays bounded. */
export function pruneShellJobs(root?: string, maxAgeMs: number = DEFAULT_MAX_AGE_MS): void {
  const terminal = listJobRecords(root)
    .filter((r) => r.status !== 'running')
    .sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));

  const cutoff = Date.now() - maxAgeMs;
  terminal.forEach((rec, index) => {
    const endedMs = Date.parse(rec.endedAt ?? rec.startedAt);
    const tooOld = Number.isFinite(endedMs) && endedMs < cutoff;
    if (tooOld || index >= MAX_TERMINAL_JOBS) {
      try { rmSync(jobDir(rec.jobId, root), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
}
