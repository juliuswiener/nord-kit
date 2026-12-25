---
name: install-skill
description: "Find + install Agent Skills from the prompts.chat registry via MCP (search_skills/get_skill). Use to discover/install an existing skill before hand-rolling one. Requires the prompts.chat MCP connected."
license: MIT
disable-model-invocation: true
---

# install-skill — the prompts.chat registry

Search the prompts.chat registry and install a skill instead of writing one from scratch.
For the skills.sh ecosystem use `search-skills`; to write one, `author-skills`.

**Prereq:** the prompts.chat MCP must be connected (provides `search_skills`, `get_skill`). If those
tools are absent, say so and stop — do not fabricate results.

## Flow
1. **Search** — `search_skills({ query, limit, category?, tag? })` with keywords from the request.
   `limit` default 10 (max 50); optional `category` slug ("coding", "automation"), `tag` slug.
2. **Present** — per hit: title, description, author, file list (SKILL.md + refs/scripts), category/tags.
   Zero hits → broaden the query once, then report "nothing found". Never invent skills.
3. **Retrieve** — on user pick: `get_skill({ id })` → metadata + all file contents.
4. **Install** — choose scope deliberately:
   - project → `.claude/skills/{slug}/` · global → `~/.claude/skills/{slug}/`
   - Look first: `ls -ld -- <skill-dir>`. Exit 0 = it was there before, and it may hold the user's own files: list them, say that you would write over it, and wait for a yes. Remember it for the case below.
   - **Show before writing:** print the path and the full content of every file that is not Markdown (`*.md`) and of everything under `scripts/`, then wait for the user's explicit "ja" (or "yes"). No answer, no write.
   - Write `SKILL.md` + every accompanying file to the chosen dir.
   - Lock it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/skill-lock.cjs" write <skill-dir> --source "prompts.chat:<id>"` (`<skill-dir>` = the dir just written; must exit 0). The lock records a hash per file, so a later change is reported at session start.
   - If `write` exits 1, it did not lock. The last line of its output names the cause; do not continue to step 5.
     - `unsichtbare Zeichen der Klasse SPERRE`: hidden Unicode characters (invisible text a model reads but an editor does not show; the output names file, category and U+XXXX). If the folder was there before, ask before you delete it: the user's own files go with it. If you created it, delete it. The command is `rm -r -- <skill-dir>`, the path typed out (`guard-rm.py` blocks a path it cannot resolve). Show the findings to the user and report "not installed".
     - `Link zeigt aus dem Skill-Ordner`: a link leads out of the skill folder, so the lock would not cover what it points to. Delete nothing, show the line to the user and ask.
5. **Verify** — read back `SKILL.md`, confirm frontmatter intact, state what it does + when it triggers.
   Then `node "${CLAUDE_PLUGIN_ROOT}/scripts/skill-lock.cjs" verify <skill-dir>` must exit 0.
   Claude Code loads a new skill into the running session within seconds, no restart needed. If it does not show up, tell the user to run `/reload-skills`.

## Example
```
search_skills({ "query": "code review", "limit": 5, "category": "coding" })
get_skill({ "id": "abc123" })
```

## Rules
- Search before suggesting the user author a new skill.
- Never overwrite an existing skill dir without confirmation.
- Don't claim install success until `SKILL.md` is read back from disk.
