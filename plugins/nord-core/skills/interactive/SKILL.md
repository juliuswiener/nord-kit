---
name: interactive
description: "Run a command that needs a real TTY or human input — sudo password, ssh passphrase, installer questions, TUI — somewhere the user can actually type. Agent subprocesses have no TTY, so such commands fail ('sudo: a terminal is required to read the password'). For a plain sudo command it uses `sudo -A` with a GUI password dialog and needs no terminal at all; for anything else it opens a real pane, preferring the tmux the user is already in and falling back to spawning a terminal window. Triggers: sudo needs password, interactive prompt, terminal required error, ssh passphrase, installer asks y/n, 'braucht ein Terminal', 'sudo geht nicht', 'da muss ich mein Passwort eingeben'."
argument-hint: "<command>"
---

# interactive — commands that need a human at a keyboard

Agent Bash has no TTY, so interactive prompts cannot read input. This gets the command
somewhere a TTY exists and the user can type.

**The secret never passes through you.** Not via `send-keys`, not as an argument, not in
a variable you construct. The user types it into a dialog or a pane. If a design would
require a secret to travel through your context, stop and hand the whole command over.

## Pick the lowest rung that applies

| # | when | what happens |
|---|---|---|
| **0** | the command is `sudo <something>` **and** a GUI is present | `sudo -A` with a password dialog that names the reason and the command. **No terminal, no tmux**, and stdout/stderr come back to you normally |
| 1 | `$TMUX` is set — you are inside the user's tmux | split a pane in their current window |
| 2 | `$HERDR_PANE_ID` is set | a herdr pane |
| 3 | `tmux -S /tmp/tmux-$(id -u)/default ls` lists a session — the user's own server; a plain `tmux ls` may show only sessions of agents, which nobody sees | new window in the session somebody is attached to, else in the first one, and say which |
| 4 | none of the above, but `$DISPLAY` or `$WAYLAND_DISPLAY` is set | create a detached tmux session **and spawn a terminal attached to it**, so it appears on screen |
| 5 | no GUI at all (headless, ssh without X) | detached tmux session; tell the user the attach command it prints |

Rungs 1–5 all end with a tmux pane, so the send/poll procedure below is identical for
each — only how the pane becomes visible differs.

## Rung 0 — `sudo -A`, the zero-window path

This is the canonical answer to "no TTY, needs a sudo password", and for the common case
(one privileged command) it is strictly better than a pane: no window to find, no
100-line capture limit, and the exit code and full output arrive the ordinary way.

```sh
# One stable helper at a literal path, copied over every time (a plugin update takes effect).
# It holds NO secret — only the call that asks for one — so there is nothing to clean up.
mkdir -p ~/.cache/nord
cp "${CLAUDE_PLUGIN_ROOT}/scripts/askpass.sh" ~/.cache/nord/askpass.sh
chmod 700 ~/.cache/nord/askpass.sh

NORD_SUDO_WHY='<one sentence, German, why this command is needed>' SUDO_ASKPASS=~/.cache/nord/askpass.sh sudo -A <cmd>
```

**`NORD_SUDO_WHY` is mandatory:** one concrete sentence, German, no secrets, no `'` in it. The
dialog shows it as "Wofür:" below "Befehl:", the command sudo really received — read from
`/proc`, not from you, so do not repeat the command in the reason. Without a reason the
dialog says "NICHT ANGEGEBEN" and Julius approves a command blind.

**Why a fixed path and not `mktemp` plus cleanup.** The obvious version ends in
`rm -f "$ASKPASS"`, and this device's `guard-rm.py` refuses that — a deletion whose target
is a runtime variable cannot be checked against the protected list, and unknown is a block.
That rule has stopped two real accidents here, so the skill bends around it rather than the
other way. Measured 2026-09-05, while testing this very procedure.

`askpass.sh` writes the typed password on stdout, `sudo -A` reads it there, and neither ever
touches your context. If it cannot read the command line, or the process that
started it does not run as root, it opens no dialog and exits 1. If
`zenity` is absent, `ssh-askpass`, `ksshaskpass` or `lxqt-openssh-askpass` take its place — they
show neither reason nor command, so state both to the user first. `systemd-ask-password` also
works but prompts on the console, not in a window — check it is visible before relying on it.

**Rung 0 covers sudo and nothing else.** An ssh passphrase, an installer asking `y/n`, or
a TUI needs a real terminal — go to rung 1.

## Rungs 1–5 — get a pane

```sh
# 1  inside tmux
tmux split-window -dv -PF '#{socket_path} #{pane_id}' bash

# 3  the user's server runs, we are outside; the session with the most clients attached, because a forgotten one
#    is seen by nobody; prints the session name too. The colon: a session named 1 is not window 1
U=/tmp/tmux-$(id -u)/default
tmux -S "$U" new-window -adt "$(tmux -S "$U" ls -F '#{session_attached} #{session_name}' | sort -s -k1,1nr | head -1 | cut -d' ' -f2-):" -PF '#{socket_path} #{pane_id} #{session_name}' bash

# 4  no session of the user, but a GUI — create one AND make it visible
N=nord-run-$$
tmux new-session -ds "$N" -PF '#{socket_path} #{pane_id}' bash
S=$(tmux display-message -pt "$N" '#{socket_path}')
if   command -v kitty     >/dev/null; then kitty --detach -e tmux -S "$S" attach -t "$N"
elif command -v alacritty >/dev/null; then setsid -f alacritty -e tmux -S "$S" attach -t "$N"
elif command -v xterm     >/dev/null; then setsid -f xterm -e tmux -S "$S" attach -t "$N"
else tmux display-message -pt "$N" 'tmux -S #{socket_path} attach -t #{session_name}'  # no window: the user types this
fi

# 5  headless — same session, no window; prints the command the user has to type
N=nord-run-$$
tmux new-session -ds "$N" -PF '#{socket_path} #{pane_id}' bash
tmux display-message -pt "$N" 'tmux -S #{socket_path} attach -t #{session_name}'
```

Each prints the socket of the server and the pane id (`/tmp/tmux-1000/default %7`). **Type both
in place of `<socket>` and `<pane>` below, never keep them in a variable:** every call is a new
shell, the variable is empty there, and tmux reads `-t ""` as the active pane — it would type into
the user's window, or close it. No id printed → no pane exists: report the error and stop.

The socket matters because an agent can have a tmux folder of its own (`TMUX_TMPDIR`): there a
plain `tmux attach` of the user does not find the session. The session name carries `$$` because
two agents can ask at the same time.

Spawn panes with an explicit `bash`: the user's default shell is fish, where `$?` does
not carry and the marker below breaks.

Rung 4 is why a terminal is spawned rather than the command being run in it directly —
the window is only how the user *reaches* the pane. Everything else keeps working
unchanged, and if the user closes the window the session survives.

## Send, poll, finish

```sh
# escape $ so the marker carries digits at runtime; the echoed command line then shows a
# literal $? and cannot false-match the grep below. <n> counts the commands in this pane (1, 2, …):
# a marker used twice would answer with the exit code of the command before
tmux -S <socket> send-keys -t '<pane>' "<cmd>; echo NORD_RC_<n>=\$?" Enter
```

Poll every ~3 s, up to 300 s — a human is in the loop, be patient:

```sh
tmux -S <socket> capture-pane -pt '<pane>' -S -100 | grep -oE 'NORD_RC_<n>=[0-9]+'
```

- Capture shows a pending prompt (`[sudo] password`, `(yes/no)`, …) → say what is being
  asked and **where to type it** (which session, window, or that a terminal just opened),
  then keep polling.
- Timeout → report the last ~20 captured lines, leave the pane open, stop.
- `RC=0` → `tmux -S <socket> kill-pane -t '<pane>'` and report. `RC≠0` → leave the pane open for
  inspection, report the code and the last ~20 lines.

## Notes

- **Long output.** `capture-pane` sees only the last ~100 scrollback lines — fine for
  prompts and short results, lossy beyond that. Make a file for this run with
  `mktemp ~/.cache/nord-run-XXXXXX` and type the path it prints in place of `<out>`: a name that two agents share
  shows one the output of the other. Redirect inside the pane: `send-keys "<cmd> > <out> 2>&1; echo NORD_RC_<n>=\$?"`,
  and read that file after the marker. Only the prompt needs the TTY; the output does not. Rung 0 has no
  such limit.
- Captured output contains no secrets — password input is not echoed.
- Several privileged steps? One pane running the whole sequence beats N panes: sudo caches
  per-TTY, so the user types once. On rung 0, chain them in a single `sudo -A sh -c '...'`
  for the same reason.
- No sudoers change is needed on any rung, and none is made.
