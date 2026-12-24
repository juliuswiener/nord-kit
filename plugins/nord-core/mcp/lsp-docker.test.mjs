#!/usr/bin/env node
/**
 * Pins how lsp_diagnostics asks Docker for a devcontainer. The question is synchronous, so a Docker that does not
 * answer stops the WHOLE MCP server, the shell tools included.
 * Why: vault audit reviews-von-nord-kit-und-den-hooks-2026-12-23, r-kit-rand Nr. 6
 *
 *   node lsp-docker.test.mjs [--bundle <path>]
 *   exit 0 = every case holds, 1 = a case is red, 2 = the probe could not run; prints "N cases, M red"
 *
 * Probes the BUILT bundle over stdio JSON-RPC, like lsp-server-env.test.mjs. `docker` and `gopls` are fakes on PATH:
 * docker logs its arguments and hangs or answers; no real Docker is asked.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const bi = argv.indexOf('--bundle');
const bundle = resolve(bi >= 0 ? argv[bi + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs'));
if (!existsSync(bundle)) {
  console.error(`lsp-docker: bundle not found: ${bundle}`);
  process.exit(2);
}

const FAKE_GOPLS = `#!/usr/bin/env node
let buf = Buffer.alloc(0);
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s); };
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); for (;;) {
  const h = buf.indexOf('\\r\\n\\r\\n'); if (h < 0) return;
  const n = Number(/Content-Length: (\\d+)/.exec(buf.subarray(0, h).toString())[1]); if (buf.length < h + 4 + n) return;
  const m = JSON.parse(buf.subarray(h + 4, h + 4 + n).toString()); buf = buf.subarray(h + 4 + n);
  if (m.method === 'initialize') send({ id: m.id, result: { capabilities: {} } });
  else if (m.method === 'textDocument/didOpen') send({ method: 'textDocument/publishDiagnostics', params: { uri: m.params.textDocument.uri, diagnostics: [] } });
  else if (m.method === 'shutdown') send({ id: m.id, result: null });
  else if (m.method === 'exit') process.exit(0); } });
setTimeout(() => process.exit(0), 60000).unref();
`;

// `docker exec -i -w <dir> <id> gopls serve` runs the fake gopls here, on the host.
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$DOCKER_LOG"
[ "$1" = "$DOCKER_HANGS_AT" ] && trap '' TERM && exec sleep 60
case "$1" in
  ps) echo c0ffee ;;
  inspect) cat "$DOCKER_INSPECT" ;;
  exec) shift 5; exec "$@" ;;
esac
`;

/** Start the bundle in a Go workspace; `labels` are those of the one running container. */
async function server({ config = false, labels = {}, env: extra = {} }, body) {
  const dir = mkdtempSync(join(tmpdir(), 'lsp-docker-'));
  const [bin, ws, log, inspect] = ['bin', 'ws', 'docker.log', 'inspect.json'].map((f) => join(dir, f));
  mkdirSync(bin);
  mkdirSync(ws);
  writeFileSync(join(ws, 'go.mod'), 'module probe\n\ngo 1.22\n');
  writeFileSync(join(ws, 'a.go'), 'package probe\n\nfunc A() {}\n');
  if (config) writeFileSync(join(ws, '.devcontainer.json'), '{"workspaceFolder":"/work"}');
  writeFileSync(join(bin, 'gopls'), FAKE_GOPLS, { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  const atWs = Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v.replace('<ws>', ws)]));
  writeFileSync(inspect, JSON.stringify([{ Id: 'c0ffee', State: { Running: true }, Config: { Labels: atWs }, Mounts: [{ Source: ws, Destination: '/work' }] }]));
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, DOCKER_LOG: log, DOCKER_INSPECT: inspect, TMPDIR: dir };
  delete env.NORD_LSP_CONTAINER_ID;
  Object.assign(env, extra);

  const child = spawn(process.execPath, [bundle], { env, cwd: ws, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let id = 0;
  let acc = '';
  child.stdout.on('data', (d) => {
    acc += d;
    for (let i; (i = acc.indexOf('\n')) >= 0; acc = acc.slice(i + 1)) {
      let m;
      try { m = JSON.parse(acc.slice(0, i)); } catch { continue; }
      waiting.get(m.id)?.(m);
    }
  });
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  /** Milliseconds until the answer; null when none came in 15 s. */
  const request = (method, params) => new Promise((done) => {
    const mine = ++id;
    const t0 = Date.now();
    const timer = setTimeout(() => done(null), 15000);
    waiting.set(mine, () => { clearTimeout(timer); done(Date.now() - t0); });
    send({ id: mine, method, params });
  });
  const tool = (name, args) => request('tools/call', { name, arguments: args });

  if (await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lsp-docker', version: '0' } }) === null) {
    console.error('lsp-docker: the bundle did not answer initialize; this is no verdict');
    process.exit(2);
  }
  send({ method: 'notifications/initialized' });
  try {
    await body({
      diagnose: () => tool('lsp_diagnostics', { file: join(ws, 'a.go') }),
      shell: () => tool('Bash', { command: 'true' }),
      asked: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    });
  } finally {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

let cases = 0;
let red = 0;
const check = (name, ok, got) => {
  cases++;
  if (!ok) red++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got: ${JSON.stringify(got)}`}`);
};
const CONFIG_LABEL = { 'devcontainer.local_folder': '<ws>' };

for (const at of ['ps', 'inspect']) {
  await server({ config: true, labels: CONFIG_LABEL, env: { DOCKER_HANGS_AT: at } }, async ({ diagnose, shell }) => {
    const first = diagnose();
    const [lsp, bash] = [await first, await shell()];
    check(`docker ${at} hangs: lsp_diagnostics answers after at most about 5 s`, lsp !== null && lsp < 8000, lsp);
    check(`docker ${at} hangs: the shell answers too`, bash !== null, bash);
  });
}

await server({ config: true, labels: CONFIG_LABEL }, async ({ diagnose, asked }) => {
  const ms = await diagnose();
  check('devcontainer.json and a matching container: the server runs in the container', ms !== null && asked().some((l) => /^exec .*c0ffee gopls serve/.test(l)), asked());
});

await server({ env: { NORD_LSP_CONTAINER_ID: 'c0ffee' } }, async ({ diagnose, asked }) => {
  const ms = await diagnose();
  check('NORD_LSP_CONTAINER_ID without a config: the server runs in that container', ms !== null && asked().some((l) => /^exec .*c0ffee gopls serve/.test(l)), asked());
});

// Even with a running container of this folder: the operator names that one in NORD_LSP_CONTAINER_ID.
await server({ labels: CONFIG_LABEL }, async ({ diagnose, asked }) => {
  const ms = await diagnose();
  check('neither a devcontainer.json nor NORD_LSP_CONTAINER_ID: docker is never asked', ms !== null && asked().length === 0, asked());
});

console.log(`${cases} cases, ${red} red`);
process.exit(red === 0 ? 0 : 1);
