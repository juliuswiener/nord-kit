#!/usr/bin/env node
/**
 * Pins the rules of src/lib/shell-safety.ts (the shell's own validator).
 *
 *   node shell-safety.test.mjs        # exit 0 = every case holds; prints "N cases, M red"
 *
 * Group A: a delete BELOW /var/tmp is allowed (scratch). Before the fix `protectedHit` took
 *   every path under /var for the system directory /var and refused them all.
 * Group B: everything that must stay refused — /var itself, /var/log, a path that leaves
 *   /var/tmp again (`..`), /var/tmp itself and its wildcard, a lookalike prefix, a second
 *   operand outside scratch, other protected paths.
 * Group C: unrelated rm cases that were fine before and must stay fine.
 * Group D: root and home deletes, refused by the other rules of the validator.
 *
 * Group E: the same deletes behind a wrapper, a keyword, a group or `bash -c`.
 * Group F: one refused command per entry of DANGEROUS_PATTERNS, each with a harmless neighbour.
 * Group G: warnings, and the same commands refused in strict mode.
 * Group H: everyday commands that look similar and must run.
 *
 * Group I: the shipped tool acts on the verdict (bridge/mcp-server.cjs, over stdio).
 *
 * Cases are plain commands handed to the pure functions; only group I runs something, and its
 * command only prints the pattern and makes a file if the refusal is missing.
 * The .ts source goes through esbuild (a devDependency here), so a Node that cannot load .ts runs it too.
 */
import { buildSync } from 'esbuild';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [bundle] = buildSync({ entryPoints: [fileURLToPath(new URL('./src/lib/shell-safety.ts', import.meta.url))],
  bundle: true, format: 'esm', platform: 'node', write: false }).outputFiles;
const { checkProtectedPaths, validateShellCommand } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`);

let cases = 0;
let red = 0;
const fail = (name, got) => { red++; console.log(`FAIL ${name}: ${got}`); };

/** The path rule alone, and the whole validator in non-strict mode (a 'warn' executes). */
const allowedHere = (cmd) => checkProtectedPaths(cmd).verdict === 'allow'
  && validateShellCommand(cmd, { strict: false }).verdict !== 'deny';

const A = [
  'rm -f /var/tmp/foerderfinder-tmp/nichts-da',
  'rm /var/tmp/foerderfinder-tmp/.probe',
  'rm -rf /var/tmp/x',
  'rm -rf /var/tmp/x/',
  'rm -rf "/var/tmp/x"',
  'rm -rf /var/tmp/x/*',
  'rm -f /var/tmp/a /var/tmp/b',
  'sudo rm -f /var/tmp/x/a',
  'cd /home/julius && rm -f /var/tmp/x/a',
  'rm -rf /var/tmp//x/./y',
];
for (const cmd of A) {
  cases++;
  if (!allowedHere(cmd)) {
    fail(`A allowed: ${cmd}`, JSON.stringify(validateShellCommand(cmd, { strict: false })));
  }
}

const B = [
  'rm -rf /var',
  'rm -f /var',
  'rm -rf /var/',
  'rm -rf /var/log',
  'rm -f /var/log/nichts-da',
  'rm -rf /var/lib/x',
  'rm -rf /var/tmp/../log',
  'rm -f /var/tmp/../log/nichts-da',
  'rm -rf /var/tmp/x/../../log',
  'rm -rf /var//tmp/../log',
  'rm -rf /var/tmp',
  'rm -rf /var/tmp/',
  'rm -rf /var/tmp/.',
  'rm -rf /var/tmp/*',
  'rm -rf /var/tmpx/a',
  'rm -f /var/tmp/a /var/log/b',
  'rm -f /var/log/b /var/tmp/a',
  'rm -rf /var/tmp/../..',
  'rm -rf /var/tmp/../*',
  'rm -rf /etc',
  'rm -rf /usr/lib/x',
];
for (const cmd of B) {
  cases++;
  const p = checkProtectedPaths(cmd);
  const v = validateShellCommand(cmd, { strict: false });
  if (p.verdict !== 'deny' || p.rule !== 'protected-path' || v.verdict !== 'deny') {
    fail(`B refused: ${cmd}`, `${JSON.stringify(p)} / validator ${v.verdict}`);
  }
}

const C = [
  'rm -rf dist/',
  'rm -rf build/',
  'rm -f ./a/b',
  'rm -rf /tmp/x',
  'rm -rf /home/julius/x',
];
for (const cmd of C) {
  cases++;
  if (!allowedHere(cmd)) fail(`C allowed: ${cmd}`, JSON.stringify(validateShellCommand(cmd, { strict: false })));
}

// Group D: the other validator rules (root, home) are refused by a rule other than protected-path.
const D = [
  'rm -rf /',
  'rm -rf /*',
  'rm -rf ~',
  'rm -rf "$HOME"',
  'rm -rf ${HOME}/',
];
for (const cmd of D) {
  cases++;
  const v = validateShellCommand(cmd, { strict: false });
  if (v.verdict !== 'deny') fail(`D refused: ${cmd}`, JSON.stringify(v));
}

const verdict = (cmd, strict = false) => validateShellCommand(cmd, { strict });
const expect = (group, cmd, want, strict) => {
  cases++;
  const v = verdict(cmd, strict);
  if (v.verdict !== want.verdict || (want.rule && v.rule !== want.rule)) fail(`${group} ${want.verdict}: ${cmd}`, JSON.stringify(v));
};

const E = [
  'sudo -E rm -rf /etc', 'sudo -u root rm -rf /etc', 'sudo -n -- rm -rf /etc', 'doas -u root rm -rf /etc',
  'env rm -rf /etc', 'env -i A=b rm -rf /etc', 'env -u X rm -rf /etc', 'command rm -rf ~',
  'if true; then rm -rf /etc; fi', 'if x; then y; else rm -rf /etc; fi', 'for d in a; do rm -rf /etc; done',
  '{ rm -rf /etc; }', '(rm -rf /etc)', '( rm -rf /etc )', '(cd /x && rm -rf /etc)', '! rm -rf /etc',
  'bash -c "rm -rf /etc"', "sh -c 'rm -rf ~'", "bash -lc 'cd /x; rm -rf /etc'", "sudo bash -o pipefail -c 'rm -rf /etc'",
  '/usr/bin/env /bin/rm -rf /etc',
  'rm -rf ~/*', 'rm -rf "$HOME"/*', 'rm -rf ${HOME}/*', 'rm -rf ~/.*', 'rm -rf /home', 'rm -rf /home/*',
  `rm -rf ${homedir()}`, `rm -rf ${homedir()}/`, `rm -rf ${homedir()}/*`,
  'find ~ -delete', 'find ~/ -type f -delete', 'find "$HOME" -mindepth 1 -delete', 'sudo find ~ -delete', `find ${homedir()} -delete`,
];
for (const cmd of E) expect('E', cmd, { verdict: 'deny' });

const F = [
  ['rm -r --no-preserve-root /x', 'rm -r --preserve-root ./x'],
  ['find / -name x -delete', 'find ./x -name y -delete'],
  ['find . -exec rm -rf {} +', 'find . -exec rm -f {} +'],
  ['find /x -execdir rm {} +', 'find ./x -execdir ls {} +'],
  ['ls | xargs rm -rf', 'ls | xargs rm -f'],
  ['dd if=x.img of=/dev/sda', 'dd if=x.img of=./img'],
  ['mkfs.ext4 /dev/sdb1', 'mkfs.ext4 ./disk.img'],
  [':(){ :|:& };:', 'f(){ :; }; f'],
  ['cat x > /dev/sdb', 'cat x > /dev/null'],
  ['chmod -R 000 x', 'chmod -R 700 x'],
  ['echo x > /etc/passwd', 'grep x /etc/passwd > ./users'],
];
for (const [bad, fine] of F) {
  expect('F', bad, { verdict: 'deny', rule: 'dangerous-pattern' });
  cases++;
  if (verdict(fine).verdict === 'deny') fail(`F allowed: ${fine}`, JSON.stringify(verdict(fine)));
}

const G = [
  ['rm -rf node_modules', 'rm-recursive-force'],
  ['rm -r "${DIR}"', 'variable-expansion'],
  ['rm -r $DIR', 'variable-expansion'],
  ['rm -r *', 'variable-expansion'],
];
for (const [cmd, rule] of G) {
  expect('G', cmd, { verdict: 'warn', rule });
  expect('G strict', cmd, { verdict: 'deny', rule }, true);
}
expect('G strict', 'ls -la', { verdict: 'allow' }, true);

const H = [
  'echo "(rm -rf /etc)"', 'git commit -m "refuse sudo rm -rf /etc"', "grep -rn 'then rm -rf ~' src",
  'command -v rm', 'env | grep HOME', 'sudo -u postgres psql -c "select 1"', 'bash -c "echo rm -rf /etc"', 'bash rm /etc',
  '(cd build && rm -rf out)', 'if [ -d out ]; then rm -rf out; fi', 'for f in a b; do rm -rf "$f"; done',
  'rm -rf ~/.cache/x', 'rm -rf ~/.cache/x/*', 'rm -rf "$HOME/x"', 'rm -f ~/*.log', `rm -rf ${homedir()}/x`, 'rm -rf /home/other/x',
  "find ~ -name '*.pyc' -delete", 'find ~/x -delete', 'find ~ -maxdepth 1 -name x -delete', 'find ~ -type f -empty -delete',
];
for (const cmd of H) {
  cases++;
  if (verdict(cmd).verdict === 'deny') fail(`H allowed: ${cmd}`, JSON.stringify(verdict(cmd)));
}

{
  const dir = mkdtempSync(join(tmpdir(), 'shell-safety-'));
  const server = spawn('node', [fileURLToPath(new URL('../bridge/mcp-server.cjs', import.meta.url))],
    { cwd: dir, env: { ...process.env, NORD_SHELL_STRICT: '' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const answers = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const ask = async (id, method, params) => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (;;) {
      const { value, done } = await answers.next();
      if (done) return {};
      const m = JSON.parse(value);
      if (m.id === id) return m.result ?? {};
    }
  };
  await ask(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const run = (id, command) => ask(id, 'tools/call', { name: 'Bash', arguments: { command } });
  const said = (r) => (r.content ?? []).map((c) => c.text).join('');
  const refused = await run(2, "touch refused; echo ':(){ :|:& };:'");
  const control = await run(3, "touch ran; echo ok");
  server.kill();
  cases += 2;
  if (!refused.isError || !/^Blocked by shell safety policy: fork bomb/.test(said(refused)) || existsSync(join(dir, 'refused'))) {
    fail('I the shipped tool refuses and runs nothing', JSON.stringify(refused));
  }
  if (control.isError || !existsSync(join(dir, 'ran'))) fail('I control: a harmless command runs', JSON.stringify(control));
  rmSync(dir, { recursive: true, force: true });
}

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
