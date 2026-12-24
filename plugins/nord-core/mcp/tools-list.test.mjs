// The built server offers exactly four tools (vault: 21-werkzeuge-von-nord-core-ruft-kaum-jemand-auf-behalten-oder-entfernen).
// Run: node tools-list.test.mjs [--bundle <file>]
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkResponse, probe } from './smoke.mjs';

const at = process.argv.indexOf('--bundle');
const BUNDLE = at > 0 ? process.argv[at + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'mcp-server.cjs');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     ${detail}`}`); failed += !ok; };

const { ok, fatal, response } = await probe(BUNDLE);
check('1 the server answers tools/list', ok, fatal);
const names = (response?.result?.tools ?? []).map((t) => t.name).sort();
check('2 it lists Bash, BashOutput, KillShell and lsp_diagnostics, nothing else', names.join() === 'Bash,BashOutput,KillShell,lsp_diagnostics', `${names.length}: ${names.join(', ')}`);
const failures = response ? checkResponse(response) : ['no response'];
check('3 the smoke test agrees', failures.length === 0, failures.join('; '));

process.exit(failed ? 1 : 0);
