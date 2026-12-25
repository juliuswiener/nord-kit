#!/bin/sh
# askpass.sh — SUDO_ASKPASS helper for Claude Code (skill "interactive", rung 0).
# One dialog shows WHICH command sudo runs and, below it, WHY (NORD_SUDO_WHY, set by the agent: untrusted
# text). The command comes first so that no reason can stand in front of it. It is read from /proc/$PPID/cmdline — the
# process that started this helper — never from the environment or an argument. Any program can give itself the command
# line of a sudo, so its effective uid must be 0 as well (/proc/$PPID/exe is not readable for a user).
# ponytail: that stops a plain imitation, not a program that starts this helper and then becomes the real sudo. Whoever
#   runs programs as this user can also draw the dialog itself; no check in here changes that.
# The typed password goes to stdout and nowhere else. No readable command line, or no root behind it -> no dialog, exit 1.
#
# zenity 4.2.2 --entry has no --no-markup and needs none: entry.c sets the text with
# gtk_label_set_text_with_mnemonic(g_strcompress(text)), and GTK escapes markup before it parses the
# mnemonics. What IS interpreted: "\" (g_strcompress) and "_" (mnemonic) — esc() doubles both.
# The label does not wrap, so wrap() breaks long lines here. It indents what follows the first line: only the three
# real lines start at the edge, and a long reason cannot put "Befehl:" there.
# ponytail: no height limit — a command of ~2500+ characters makes a dialog taller than the screen;
#   if that ever happens, fail closed above a limit. Look-alike letters and zero-width characters in arguments are shown as is.

esc() { LC_ALL=C sed -e 's/\\/\\\\/g' -e 's/_/__/g'; }
wrap() { printf '%s\n' "$1" | fold -s -w 68 | sed '2,$s/^/    /'; }

[ "$(awk '/^Uid:/ { print $3 }' "/proc/$PPID/status" 2>/dev/null)" = 0 ] ||
  { echo "askpass.sh: der Aufrufer (PID $PPID) ist kein sudo mit root-Rechten, kein Dialog" >&2; exit 1; }

# argv, NUL-separated -> shell-quoted words; control characters become $'..' escapes. Empty: no output. So do the
# characters that start a new line in the label or turn it around: U+0080..U+009F, U+200E, U+200F, U+2028..U+202E,
# U+2066..U+2069, and the right-to-left scripts: U+0590..U+08FF, U+FB1D..U+FDFF, U+FE70..U+FEFF, U+10800..U+10FFF, U+1E800..U+1EFFF.
cmd=$(LC_ALL=C od -An -v -tu1 "/proc/$PPID/cmdline" 2>/dev/null | LC_ALL=C awk '
function flush(   q, x, i) {
  while (match(q2, turn)) {
    ctrl = 1; x = ""
    for (i = 0; i < RLENGTH; i++) x = x sprintf("\\x%02x", ord[substr(q2, RSTART + i, 1)])
    q2 = substr(q2, 1, RSTART - 1) x substr(q2, RSTART + RLENGTH)
  }
  q = cur == "" ? "\047\047" : safe ? cur : ctrl ? "$\047" q2 "\047" : "\047" q1 "\047"
  out = out (n++ ? " " : "") q; total += length(cur)
  cur = q1 = q2 = ""; safe = 1; ctrl = 0
}
BEGIN {
  safe = 1; for (i = 128; i < 256; i++) ord[sprintf("%c", i)] = i
  turn = "\302[\200-\237]|\342\200[\216\217\250-\256]|\342\201[\246-\251]"
  turn = turn "|\326[\220-\277]|[\327-\337][\200-\277]|\340[\240-\243][\200-\277]|\357\254[\235-\277]"
  turn = turn "|\357[\255-\267][\200-\277]|\357\271[\260-\277]|\357[\272\273][\200-\277]|\360[\220\236][\240-\277][\200-\277]"
}
{ for (i = 1; i <= NF; i++) {
    b = $i + 0
    if (b == 0) { flush(); continue }
    c = sprintf("%c", b); cur = cur c
    if (c !~ /[A-Za-z0-9_@%+=:,.\/-]/) safe = 0
    if (b < 32 || b == 127) {
      ctrl = 1; q1 = q1 c
      q2 = q2 (b == 9 ? "\\t" : b == 10 ? "\\n" : b == 13 ? "\\r" : b == 27 ? "\\e" : sprintf("\\x%02x", b))
    } else if (b == 39) { q1 = q1 "\047\\\047\047"; q2 = q2 "\\\047" }
    else if (b == 92) { q1 = q1 c; q2 = q2 "\\\\" }
    else { q1 = q1 c; q2 = q2 c }
  } }
END { if (cur != "") flush(); if (total > 0) print out }')
[ -n "$cmd" ] || { echo "askpass.sh: Befehlszeile von sudo (PID $PPID) nicht lesbar, kein Dialog" >&2; exit 1; }

# The reason is the agent's text. One line: control characters and the Unicode line breaks U+0085, U+2028
# and U+2029 (Pango breaks there) become blanks, runs of blanks shrink to one. At most 240 bytes; iconv
# drops invalid bytes and the character the cut split. So no fake "Befehl:" line, and nothing is pushed away.
all=$(printf '%s' "${NORD_SUDO_WHY-}" | LC_ALL=C sed -e 's/\xe2\x80[\xa8\xa9]/ /g' -e 's/\xc2\x85/ /g' |
  LC_ALL=C tr -s '[:cntrl:] ' '[ *]' | LC_ALL=C sed -e 's/^ *//' -e 's/ *$//')
why=$(printf '%s' "$all" | head -c 240 | iconv -c -f UTF-8 -t UTF-8)
[ "$why" = "$all" ] || why="$why … (gekürzt)"
[ -n "$why" ] || why='NICHT ANGEGEBEN (der Agent hat keinen Grund genannt)'

text=$({ echo 'Claude Code fragt nach deinem sudo-Passwort.'; wrap "Befehl: $cmd"; wrap "Wofür: $why"; } | esc)
exec zenity --entry --hide-text --title='sudo-Passwort für Claude Code' --text="$text" 2>/dev/null
