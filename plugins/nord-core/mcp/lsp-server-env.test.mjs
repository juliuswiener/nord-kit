#!/usr/bin/env node
/**
 * Pins the environment the LSP pool gives to a language server it starts: gopls gets a soft memory limit
 * (GOMEMLIMIT) unless the environment of the MCP server already sets one.
 * Why: vault ticket die-sprachserver-gopls-der-lsp-werkzeuge-belegen-je-1-2-gb-und-starten-in-vielen-sitzungen-zugleich
 * (measured 2026-12-14 on orch_tui: a fresh gopls peaks at 1.1 to 1.6 GB; GOMEMLIMIT=512MiB cuts the peak by about 37 %).
 *
 *   node lsp-server-env.test.mjs [--bundle <path>]
 *   exit 0 = every case holds, 1 = a case is red, 2 = the probe could not run; prints "N cases, M red"
 *
 * Probes the BUILT bundle (default ../bridge/mcp-server.cjs) over stdio JSON-RPC, like smoke.mjs
 * (TOOLING.md: probe the built artifact, not src/). The server is a FAKE gopls on PATH that records its argv and
 * its GOMEMLIMIT; no real gopls, no network. The test pins THAT a limit arrives and that the operator's value wins,
 * not WHICH value: the default is a runtime choice, not a test rule.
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
  console.error(`lsp-server-env: bundle not found: ${bundle}`);
  process.exit(2);
}

const FAKE_GOPLS = `#!/usr/bin/env node
require('fs').writeFileSync(process.env.REC, JSON.stringify({ args: process.argv.slice(2), GOMEMLIMIT: process.env.GOMEMLIMIT ?? null }));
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

/** Ask the bundle for lsp_diagnostics on a .go file and return what the fake gopls recorded (null: none started). */
function probe(parentGoMemLimit) {
  const dir = mkdtempSync(join(tmpdir(), 'lsp-server-env-'));
  const bin = join(dir, 'bin');
  const ws = join(dir, 'ws');
  const rec = join(dir, 'rec.json');
  mkdirSync(bin);
  mkdirSync(ws);
  writeFileSync(join(ws, 'go.mod'), 'module probe\n\ngo 1.22\n');
  writeFileSync(join(ws, 'a.go'), 'package probe\n\nfunc A() {}\n');
  writeFileSync(join(bin, 'gopls'), FAKE_GOPLS, { mode: 0o755 });
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, REC: rec, TMPDIR: dir };
  delete env.GOMEMLIMIT;
  if (parentGoMemLimit) env.GOMEMLIMIT = parentGoMemLimit;
  return new Promise((done) => {
    const child = spawn(process.execPath, [bundle], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const rpc = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    let acc = '';
    let sent = false;
    const finish = () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      const seen = existsSync(rec) ? JSON.parse(readFileSync(rec, 'utf8')) : null;
      rmSync(dir, { recursive: true, force: true });
      done(seen);
    };
    const timer = setTimeout(finish, 25000);
    child.stdout.on('data', (d) => {
      acc += d;
      let i;
      while ((i = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, i);
        acc = acc.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1 && !sent) {
          sent = true;
          rpc({ method: 'notifications/initialized' });
          rpc({ id: 2, method: 'tools/call', params: { name: 'lsp_diagnostics', arguments: { file: join(ws, 'a.go') } } });
        }
        if (m.id === 2) finish();
      }
    });
    rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lsp-server-env', version: '0' } } });
  });
}

let cases = 0;
let red = 0;
const check = (name, ok, got) => {
  cases++;
  if (!ok) red++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got: ${JSON.stringify(got)}`}`);
};

const plain = await probe(null);
if (!plain || plain.args[0] !== 'serve') {
  console.error(`lsp-server-env: the pool did not start \`gopls serve\` (saw ${JSON.stringify(plain)}); this is no verdict`);
  process.exit(2);
}
check('AK1 gopls started by the pool carries a GOMEMLIMIT when the MCP server has none',
  typeof plain.GOMEMLIMIT === 'string' && /^\d+(B|KiB|MiB|GiB|TiB)?$/.test(plain.GOMEMLIMIT), plain);

const operator = await probe('777MiB');
check('AK2 a GOMEMLIMIT set in the environment of the MCP server reaches gopls unchanged',
  operator?.GOMEMLIMIT === '777MiB', operator);

console.log(`${cases} cases, ${red} red`);
process.exit(red === 0 ? 0 : 1);
