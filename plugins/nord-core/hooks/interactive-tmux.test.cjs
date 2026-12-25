#!/usr/bin/env node
// Runs the tmux commands of skills/interactive/SKILL.md the way an agent of orch does: no $TMUX,
// a tmux folder of its own. The user has another folder. Neither is the real one.
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

if (spawnSync('tmux', ['-V']).status !== 0) {
  console.log('skip interactive-tmux: no tmux here, nothing was checked');
  process.exit(0);
}

const skill = fs.readFileSync(path.join(__dirname, '../skills/interactive/SKILL.md'), 'utf8');
const block = skill.split('## Rungs 1–5')[1].split('```sh\n')[1].split('```')[0];
const USER_SOCKET = '/tmp/tmux-$(id -u)/default';
const rung = n => {
  const text = block.split(new RegExp(`^# ${n}  .*$`, 'm'))[1].split(/^# \d /m)[0];
  assert.ok(text.includes('tmux'), `rung ${n} not found`);
  return text;
};

// Short: the path of a unix socket holds about 100 characters.
const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'it-'));
const [agentDir, userDir] = ['a', 'u'].map(name => path.join(dir, name));
const socket = folder => path.join(folder, `tmux-${process.getuid()}`, 'default');
for (const folder of [agentDir, userDir]) fs.mkdirSync(path.dirname(socket(folder)), { recursive: true, mode: 0o700 });

// Without the settings of the user: their plugins start servers of their own.
const real = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh\nexec '${real}' -f /dev/null "$@"\n`, { mode: 0o755 });

const { TMUX, TMUX_PANE, TMUX_TMPDIR, ...outer } = process.env;
const env = { ...outer, PATH: `${dir}:${outer.PATH}` };
const sh = (folder, command) => {
  const run = spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { ...env, TMUX_TMPDIR: folder } });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
};
const agent = command => sh(agentDir, command.replaceAll(USER_SOCKET, socket(userDir)));
const user = command => sh(userDir, command);

try {
  // Rung 5, two agents at once: two sessions, and the printed command finds each one.
  const panes = [agent(rung(5)), agent(rung(5))].map(({ code, out, err }) => {
    assert.strictEqual(code, 0, err);
    const [ids, attach] = out.split('\n');
    const check = user(attach.replace(' attach ', ' has-session '));
    assert.strictEqual(check.code, 0, `the user does not find the session: ${attach}: ${check.err}`);
    return ids;
  });
  assert.notStrictEqual(panes[0], panes[1], 'two agents share one pane');

  // Send and poll with the socket and the pane that rung 5 printed, also from another folder.
  const [server, pane] = panes[0].split(' ');
  user(`tmux -S ${server} send-keys -t '${pane}' 'echo NORD_RC_1=$?' Enter; sleep 1`);
  assert.match(user(`tmux -S ${server} capture-pane -pt '${pane}' -S -100`).out, /^NORD_RC_1=0$/m);

  // Rung 3 while only agents have sessions: no pane, so rung 4 is next.
  const when = skill.match(/^\| 3 \| `([^`]+)`/m)[1];
  assert.notStrictEqual(agent(when).code, 0, 'rung 3 applies although the user has no session');
  assert.doesNotMatch(agent(rung(3)).out, /%\d/, 'rung 3 opens a window nobody sees');

  // Rung 3 with a session of the user: the window opens there.
  user("tmux new-session -ds mensch 'sleep 60'");
  assert.strictEqual(agent(when).code, 0);
  assert.match(agent(rung(3)).out, new RegExp(`^${socket(userDir)} %\\d+ mensch$`));

  // Somebody sits in `mensch`; `alt` and a forgotten nord-run-1 come first in the alphabet, and nobody sees them.
  user("tmux new-session -ds alt 'sleep 60'; tmux new-session -ds 'aa nord-run-1' 'sleep 60'");
  const human = spawn('tmux', ['-S', socket(userDir), '-C', 'attach', '-t', 'mensch'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    for (let i = 0; i < 50 && user("tmux ls -F '#{session_attached}' | sort -n | tail -1").out !== '1'; i++) spawnSync('sleep', ['0.1']);
    assert.match(agent(rung(3)).out, /%\d+ mensch$/, 'rung 3 opens the window in a session nobody is attached to');
  } finally { human.kill(); }

  // tmux names a session 0, 1, … by itself, and reads a bare number after -t as a window of the session used last.
  user("tmux new-session -ds 1 'sleep 60'; for s in mensch alt 'aa nord-run-1'; do tmux kill-session -t \"$s\"; done");
  const one = spawn('tmux', ['-S', socket(userDir), '-C', 'attach', '-t', '1'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    for (let i = 0; i < 50 && user("tmux ls -F '#{session_attached}'").out !== '1'; i++) spawnSync('sleep', ['0.1']);
    user("sleep 1.1; tmux new-session -ds other 'sleep 60'; tmux new-window -dt other: 'sleep 60'");
    assert.strictEqual(user("tmux ls -F '#{session_attached} #{session_name} #{session_windows}'").out, '1 1 1\n0 other 2');
    assert.match(agent(rung(3)).out, /%\d+ 1$/, 'rung 3 takes the name of a session for the number of a window');
  } finally { one.kill(); }

  // Rung 4 without a terminal program: the session exists, the socket is the one of the agent, and the user is told how to get there.
  const bare = rung(4).replace(/command -v \w+/g, 'false');
  assert.match(agent(bare).out, new RegExp(`^${socket(agentDir)} %\\d+\\ntmux -S ${socket(agentDir)} attach -t nord-run-\\d+$`));
  assert.strictEqual((rung(4).match(/tmux -S "\$S" attach -t "\$N"/g) || []).length, 3);

  // Long output: two runs of one agent, or two agents, never write one file.
  const long = skill.slice(skill.indexOf('- **Long output.**'), skill.indexOf('- Captured output'));
  const make = (long.match(/`(mktemp [^`]+)`/) || [])[1];
  assert.ok(make && /send-keys "<cmd> > <out> 2>&1;/.test(long), 'the text gives no command that makes a file per run');
  fs.mkdirSync(path.join(dir, 'home/.cache'), { recursive: true });
  const [out1, out2] = [1, 2].map(() => sh(agentDir, `HOME=${path.join(dir, 'home')}; ${make}`).out);
  assert.ok(out1 !== out2 && [out1, out2].every(f => f.startsWith(path.join(dir, 'home/.cache/nord')) && fs.existsSync(f)), `${out1} ${out2}`);
  console.log('ok: interactive-tmux');
} finally {
  for (const folder of [agentDir, userDir]) spawnSync('tmux', ['-S', socket(folder), 'kill-server'], { env });
  fs.rmSync(dir, { recursive: true, force: true });
}
