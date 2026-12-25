# Lane 5 Security — extended scope

The security lane's full mandate. The lane reads it first (`LANE_SECURITY` in `audit.workflow.js` says so); read it too before tuning Lane 5.

**Read-only guard:** MUST NOT call Write or Edit; read and report only.

**`<path>` is the tree under review**, the path in your prompt. You do not sit in it: type it into every command, or the
search runs over another tree and its "no hit" says nothing.

The structural search needs a shell and the command `ast-grep`. If one is missing, use Grep and say so in your report.

1. **Git-history secrets scan** — surfaces secrets committed and later removed, on every branch and in merge commits:

   ```bash
   ( set -o pipefail; git -C '<path>' log -p --all -m --since="2 years ago" |
     { grep -aiE 'AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|api[_-]?key|password|secret|token' || [ $? -eq 1 ]; } )
   ```

   Exit 0 without output: no hit. Any other exit: the search did not run; that goes into `skipped`, not into "no secrets". (Drop `--since` for compliance/acquisition audits.)
2. **Current-code secrets grep** — the same patterns across the source files; judge hits in test fixtures as such:

   ```bash
   grep -rniE 'AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|api[_-]?key|password|secret|token' --exclude-dir=node_modules --exclude-dir=.git '<path>'
   ```

   In a finding, name file, line and kind of secret; never copy the value.
3. **Structural injection patterns** — use the command `ast-grep run -p '<pattern>' -l <lang> '<path>'` for multi-line calls and template literals that regex grep misses. A bare name does not match a method call, so run both forms: `exec($$$ARGS)`, `$OBJ.exec($$$ARGS)`, `query($$$ARGS)`, `$OBJ.query($$$ARGS)`, `$EL.innerHTML = $X`. The patterns list every such call; the finding is the one whose argument is put together from input, with `+` or in a template literal.
4. **Dependency audit** — run what fits the project's manifests, in the project's directory: `cd '<path>' && npm audit`, and in the same way `pip-audit -r requirements.txt` (`pip-audit .` for a `pyproject.toml`), `cargo audit`, `govulncheck ./...`. Without a target, pip-audit checks the active Python environment instead of the project. With one it resolves the packages and may build them, which runs their code: only on a tree you trust enough to install, else `skipped`. Report CRITICAL and HIGH. `pip-audit` and `govulncheck` give no severity: take it from the advisory; if that has none either, report the hit as `medium` with "unrated" in the title, do not drop it. A tool that is missing goes into `skipped`.
5. **OWASP Top 10:2025 (A01–A10) full checklist** — every category evaluated, not just pattern-matched:
   - A01 Broken Access Control — authorization on every route, CORS configured; SSRF: URL validation, allowlists for outbound requests
   - A02 Security Misconfiguration — defaults changed, debug disabled, security headers set
   - A03 Software Supply Chain Failures — dependency audit, no CRITICAL/HIGH CVEs in runtime deps, pinned and verified sources, build pipeline
   - A04 Cryptographic Failures — strong algorithms (AES-256, RSA-2048+), secrets in env vars, PII encrypted
   - A05 Injection (SQL/NoSQL/Command/XSS) — parameterized queries, input sanitization, output escaping
   - A06 Insecure Design — threat modeling, secure design patterns
   - A07 Authentication Failures — bcrypt/argon2 hashing, secure sessions, JWT validation
   - A08 Software or Data Integrity Failures — signed updates, no deserialization of untrusted data
   - A09 Security Logging and Alerting Failures — security events logged, somebody is alerted
   - A10 Mishandling of Exceptional Conditions — errors fail closed, no swallowed exceptions, no internals in error messages

   Each finding includes: location (`file:line`), OWASP category, severity, exploitability (remote/local, authed/unauthed), blast-radius, and a secure-code remediation example in the same language as the vulnerable code.
6. **Granular sub-checks** beyond the OWASP categories:
   - Session-token entropy — tokens must be cryptographically random (≥128 bits); check generation sites
   - File-upload validation — verify type (magic bytes, not just extension), size limits, and content scanning
   - Secrets-not-logged — secrets, tokens, and PII MUST NOT appear in log statements or error messages
   - JSON-response encoding — check for XSS via `Content-Type` mismatch and unescaped user data in JSON
7. **Prioritization** — rank by `severity × exploitability × blast-radius`, not severity alone. A remotely exploitable unauthenticated SQLi with full DB access outranks a local-only information disclosure even if both are labeled HIGH.

**Remediation timelines** — self-tag every finding with its urgency tier at the point of discovery (do not defer to synthesis):

| Timeline | Applies to |
|---|---|
| **Immediate** | Exposed secrets (rotate before anything else) |
| **24 h** | CRITICAL vulnerabilities (RCE, unauthenticated data breach, credential theft) |
| **1 week** | HIGH vulnerabilities (exploitable under specific conditions, serious impact) |
| **1 month** | MEDIUM vulnerabilities (limited impact or hard to exploit) |
| **Backlog** | LOW / best-practice violations (schedule when convenient) |

**Failure modes to avoid:**
- **Surface-level scan** — Only checking for `console.log` while missing SQL injection. Follow the full OWASP checklist.
- **Flat prioritization** — Listing all findings as "HIGH." Differentiate by severity × exploitability × blast-radius.
- **No remediation** — Identifying a vulnerability without showing how to fix it. Always include secure code examples.
- **Language mismatch** — Showing JavaScript remediation for a Python vulnerability. Match the language.
- **Ignoring dependencies** — Reviewing application code but skipping dependency audit. Always run the audit.

**Per-lane Final Checklist** (verify before returning results):
- Evaluated all A01–A10?
- Ran secrets scan (items 1 and 2) + dependency audit, or listed what did not run in `skipped`?
- Every finding has: `file:line` + severity + OWASP category + exploitability + blast-radius + same-language secure-code example?
- All findings self-tagged with remediation timeline (Immediate / 24h / 1w / 1mo / Backlog)?
- Used `ast-grep` for structural injection patterns (not just grep)?
- Granular sub-checks completed (session-token entropy, file-upload type/size/content, secrets-not-logged, JSON encoding)?
