/**
 * The MCP server's warm language servers, offered to the edit-diag hook.
 *
 * A hook is a fresh process per edit, so a pool it holds is always cold:
 * TypeScript 7.1 s per edit, measured. The MCP server lives for the whole
 * session and keeps its pool warm, so it answers on a Unix socket and the hook
 * asks there first. Vault: edit-diagnose-laeuft-ueber-den-warmen-mcp-server,
 * narrowed by die-edit-diagnose-fragt-nur-den-mcp-server-der-eigenen-sitzung.
 *
 * One socket per server process: <tmpdir>/nord-lsp-<uid>/<ppid>-<pid>.sock.
 * The hook asks ONLY the server of its own session: the one whose parent
 * process (<ppid>, Claude Code) is an ancestor of the hook. A foreign server
 * is never asked -- its language servers would grow in another session's
 * memory and die with it. Session id is no key: it changes on /clear, the
 * server stays.
 * ponytail: ancestors come from /proc (Linux); elsewhere only the direct
 * parent counts, which finds no server behind a shell and the hook computes
 * in-process. A nested claude without an MCP server of its own would find its
 * outer session's; add a "is this process claude" test if that ever matters.
 *
 * Wire format: one JSON line in, one JSON line out, then close. The line out is
 * the result, { refused: <text> } when the pool is full and every server of the
 * kind is busy (LspPoolFullError), or { error: <text> } for anything else.
 */

import { createServer, createConnection } from 'net';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LspPoolFullError } from './client.js';
import { editDiagnostics } from './edit-diagnostics.js';
import type { EditDiagnosticsRequest, EditDiagnosticsResult } from './edit-diagnostics.js';

export function diagSocketDir(): string {
  return join(tmpdir(), `nord-lsp-${process.getuid ? process.getuid() : 0}`);
}

/**
 * Whether nobody else can put a socket into the directory. Its name is predictable and /tmp is
 * open to all: whoever made it first would be sent the whole text of every edited file.
 */
function isPrivate(dir: string): boolean {
  if (!process.getuid) return true;
  const st = lstatSync(dir);
  return st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o022) === 0;
}

/** Start answering. Never throws: a diagnostics nicety must not break the MCP server. */
export function startDiagSocket(): void {
  try {
    const dir = diagSocketDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isPrivate(dir)) return;
    const path = join(dir, `${process.ppid}-${process.pid}.sock`);
    if (existsSync(path)) unlinkSync(path);

    const server = createServer((conn) => {
      let buf = '';
      conn.setEncoding('utf8');
      conn.on('data', async (chunk) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        let reply: unknown;
        try {
          reply = await editDiagnostics(JSON.parse(buf.slice(0, nl)) as EditDiagnosticsRequest);
        } catch (e) {
          reply = e instanceof LspPoolFullError
            ? { refused: e.message }
            : { error: e instanceof Error ? e.message : String(e) };
        }
        conn.end(JSON.stringify(reply) + '\n');
      });
      conn.on('error', () => { /* the hook went away; nothing to answer */ });
    });
    server.on('error', () => { /* socket unusable; the hook falls back to in-process */ });
    server.listen(path, () => {
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
    });
    // The socket must never be what keeps the MCP server alive after stdin closes.
    server.unref();

    // The MCP server's shutdown handlers end in process.exit, so 'exit' covers
    // them. A SIGKILLed server leaves the socket behind; requestEditDiagnostics
    // removes sockets of dead pids.
    process.once('exit', () => { try { unlinkSync(path); } catch { /* already gone */ } });
  } catch {
    // No socket: the hook computes in-process, slowly but correctly.
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parentOf(pid: number): number | null {
  try {
    const st = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);   // "S <ppid> ..." after "(comm)"
  } catch { return null; }
}

/** This process's ancestors, nearest first. pid 0 and 1 never count: an orphan's parent is not a session. */
export function ancestors(): number[] {
  const out: number[] = [];
  let p: number | null = process.ppid;
  while (p && p > 1 && out.length < 32 && !out.includes(p)) { out.push(p); p = parentOf(p); }
  return out;
}

const NO_ANSWER: EditDiagnosticsResult = { before: [], after: [], answered: false, indexState: 'unknown' };

function ask(path: string, req: EditDiagnosticsRequest, timeoutMs: number): Promise<EditDiagnosticsResult | null> {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (v: EditDiagnosticsResult | null) => { if (!done) { done = true; conn.destroy(); resolve(v); } };
    const conn = createConnection(path, () => conn.write(JSON.stringify(req) + '\n'));
    conn.setEncoding('utf8');
    conn.setTimeout(timeoutMs, () => finish(null));
    conn.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const r = JSON.parse(buf.slice(0, nl));
        if (r && typeof r.refused === 'string') {
          finish({ ...NO_ANSWER, refused: r.refused });
          return;
        }
        finish(r && Array.isArray(r.after) ? r as EditDiagnosticsResult : null);
      } catch { finish(null); }
    });
    conn.on('error', () => finish(null));
    conn.on('close', () => finish(null));
  });
}

/**
 * Ask the live MCP server of this session. null = nobody answered; the caller
 * computes in-process. Sockets of dead processes are removed on the way, those
 * of live servers of other sessions are left alone and never asked. A refusal
 * (result.refused) is an answer: it ends the search, because an in-process run
 * would start one more language server. A directory that is not ours alone
 * is refused too: nothing is sent, and the caller says so.
 */
export async function requestEditDiagnostics(
  req: EditDiagnosticsRequest,
  timeoutMs: number,
): Promise<EditDiagnosticsResult | null> {
  const dir = diagSocketDir();
  let names: string[];
  try {
    if (!isPrivate(dir)) {
      return { ...NO_ANSWER, refused: `${dir} belongs to another account or others can write to it; remove it` };
    }
    names = readdirSync(dir);
  } catch { return null; }   // no directory: no server of this session
  const mine = ancestors();
  const own: { path: string; rank: number }[] = [];
  for (const name of names) {
    // <ppid>-<pid>.sock; the old <pid>.sock of a server from before this scheme has no session and is never asked.
    const m = /^(?:(\d+)-)?(\d+)\.sock$/.exec(name);
    if (!m) continue;
    const path = join(dir, name);
    if (!alive(Number(m[2]))) {
      try { unlinkSync(path); } catch { /* raced */ }
      continue;
    }
    const rank = m[1] === undefined ? -1 : mine.indexOf(Number(m[1]));
    if (rank >= 0) own.push({ path, rank });
  }
  own.sort((a, b) => a.rank - b.rank);
  for (const { path } of own) {
    const r = await ask(path, req, timeoutMs);
    if (r) return r;
  }
  return null;
}
