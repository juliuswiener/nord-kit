// A language server that dies on start must not take the MCP server with it: every tool of the
// session (Bash too) lives in that process. Run: node lsp-server-crash.test.mjs [--bundle <file>]
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');
const ROUNDS = 6; // the write races the death of the server: 5 of 6 rounds were red before the fix
const dir = mkdtempSync(join(tmpdir(), 'lsp-crash-'));
mkdirSync(join(dir, 'bin'));
writeFileSync(join(dir, 'bin', 'vscode-json-language-server'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
writeFileSync(join(dir, 'a.json'), '{');

function round() {
  return new Promise((done) => {
    const p = spawn('node', [BUNDLE], { cwd: dir, env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => end('no answer after 20 s'), 20000);
    const end = (red) => { clearTimeout(timer); p.removeAllListeners('exit'); p.kill('SIGKILL'); done(red); };
    const send = (o) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    p.stdin.on('error', () => {});
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => end(`MCP server died, exit ${code}: ${(/Error: [^\n]*/.exec(err) || [''])[0]}`));
    p.stdout.on('data', (d) => {
      out += d;
      const answers = out.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      const lsp = answers.find((a) => a.id === 2), bash = answers.find((a) => a.id === 3);
      if (lsp && !bash && !end.asked) { end.asked = true; send({ id: 3, method: 'tools/call', params: { name: 'Bash', arguments: { command: 'echo still-here' } } }); }
      if (bash) end(!JSON.stringify(bash).includes('still-here') ? 'Bash gave no answer'
        : /no diagnostics|no issues/i.test(JSON.stringify(lsp)) ? `a crash reads as clean: ${JSON.stringify(lsp).slice(0, 200)}` : null);
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'lsp_diagnostics', arguments: { file: join(dir, 'a.json') } } });
  });
}

let red = 0;
for (let i = 1; i <= ROUNDS; i++) {
  const why = await round();
  if (why) { red++; console.log(`RED round ${i}: ${why}`); }
}
rmSync(dir, { recursive: true, force: true });
console.log(`${ROUNDS} rounds, ${red} red`);
process.exit(red ? 1 : 0);
