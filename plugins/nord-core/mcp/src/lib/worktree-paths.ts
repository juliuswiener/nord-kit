/**
 * Worktree Path Enforcement
 *
 * Provides strict path validation and resolution for .nord/ paths,
 * ensuring all operations stay within the worktree boundary.
 *
 * Supports NORD_STATE_DIR environment variable for centralized state storage.
 * When set, state is stored at $NORD_STATE_DIR/{project-identifier}/ instead
 * of {worktree}/.nord/. This preserves state across worktree deletions.
 */

import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { resolve, normalize, relative, sep, join, isAbsolute, basename, dirname } from 'path';
import { getClaudeConfigDir } from '../utils/config-dir.js';

/**
 * Workspace marker filename. A directory containing this file is treated as
 * the NORD anchor regardless of git status — enables multi-repo workspaces
 * where the parent dir is not itself a git repo (issue: bidchex-repos style).
 *
 * The marker can be empty or a JSON file with optional fields:
 *   { "id": "stable-workspace-identifier" }
 *
 * Resolution order in getNordRoot(): NORD_STATE_DIR > workspace marker > git > cwd.
 */
export const WORKSPACE_MARKER = '.nord-workspace';

/** Standard .nord subdirectories */
export const NordPaths = {
  ROOT: '.nord',
  STATE: '.nord/state',
  SESSIONS: '.nord/state/sessions',
  PLANS: '.nord/plans',
  RESEARCH: '.nord/research',
  NOTEPAD: '.nord/notepad.md',
  PROJECT_MEMORY: '.nord/project-memory.json',
  DRAFTS: '.nord/drafts',
  NOTEPADS: '.nord/notepads',
  LOGS: '.nord/logs',
  SCIENTIST: '.nord/scientist',
  AUTOPILOT: '.nord/autopilot',
  SKILLS: '.nord/skills',
  SHARED_MEMORY: '.nord/state/shared-memory',
  DEEPINIT_MANIFEST: '.nord/deepinit-manifest.json',
} as const;

/**
 * LRU cache for worktree root lookups to avoid repeated git subprocess calls.
 * Bounded to MAX_WORKTREE_CACHE_SIZE entries to prevent memory growth when
 * alternating between many different cwds (cache thrashing).
 */
const MAX_WORKTREE_CACHE_SIZE = 8;
const worktreeCacheMap = new Map<string, string>();
/** LRU cache for literal git-toplevel lookups (getGitTopLevel, no submodule climb). */
const toplevelCacheMap = new Map<string, string>();
/** LRU cache for outermost superproject root lookups, including negative results. */
const superprojectCacheMap = new Map<string, string | null>();

/**
 * LRU cache for workspace marker lookups.
 */
const workspaceCacheMap = new Map<string, string | null>();

interface WorkspaceMarkerConfig {
  id?: string;
}

/**
 * Walk up from the given directory looking for a WORKSPACE_MARKER file.
 * Returns the directory containing the marker, or null if none found before
 * reaching the filesystem root or the user's home directory.
 *
 * Walking stops at the home directory to prevent accidentally treating a
 * stray marker in $HOME or above as a workspace anchor.
 */
export function findWorkspaceRoot(startDir?: string): string | null {
  if (process.env.NORD_DISABLE_MULTIREPO === '1') return null;
  const effectiveStart = startDir || process.cwd();
  let current: string;
  try {
    current = resolve(effectiveStart);
  } catch {
    return null;
  }

  if (workspaceCacheMap.has(current)) {
    const cached = workspaceCacheMap.get(current) ?? null;
    workspaceCacheMap.delete(current);
    workspaceCacheMap.set(current, cached);
    return cached;
  }

  const home = (() => {
    try { return resolve(homedir()); } catch { return null; }
  })();

  let cursor = current;
  let result: string | null = null;
  while (true) {
    // Stop before scanning $HOME (or above) so a stray ~/.nord-workspace does
    // not collapse unrelated repos under home into one shared state root.
    if (home && cursor === home) break;
    if (existsSync(join(cursor, WORKSPACE_MARKER))) {
      result = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (workspaceCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = workspaceCacheMap.keys().next().value;
    if (oldest !== undefined) workspaceCacheMap.delete(oldest);
  }
  workspaceCacheMap.set(current, result);
  return result;
}

/**
 * Read optional workspace marker config (id override). Returns {} when the
 * marker is empty or unparseable — callers should not throw on config errors.
 */
export function readWorkspaceMarkerConfig(workspaceRoot: string): WorkspaceMarkerConfig {
  try {
    const raw = readFileSync(join(workspaceRoot, WORKSPACE_MARKER), 'utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as WorkspaceMarkerConfig;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * If `cwd` is inside a git submodule, return the outermost superproject working
 * tree; otherwise return null. A submodule is a full git repo, so
 * `git rev-parse --show-toplevel` stops at the submodule and `.nord/` would be
 * created there instead of at the monorepo root (#3349). Climbing via
 * `--show-superproject-working-tree` anchors state to the superproject, walking
 * up through nested submodules until no superproject remains.
 */
function isDefinitiveNonGitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, stderr } = error as { status?: unknown; stderr?: unknown };
  if (status !== 128) return false;
  const output =
    typeof stderr === 'string'
      ? stderr
      : Buffer.isBuffer(stderr)
        ? stderr.toString()
        : '';
  return /not a git repository/i.test(output);
}

function resolveSuperprojectRoot(cwd: string): string | null {
  const cacheKey = resolve(cwd);
  if (superprojectCacheMap.has(cacheKey)) {
    const cached = superprojectCacheMap.get(cacheKey) ?? null;
    superprojectCacheMap.delete(cacheKey);
    superprojectCacheMap.set(cacheKey, cached);
    return cached;
  }

  let anchor: string | null = null;
  let probeCwd = cacheKey;
  let completed = false;
  // Bounded by submodule nesting depth; guard against pathological loops.
  for (let depth = 0; depth < 32; depth++) {
    let superRoot: string;
    try {
      superRoot = execFileSync('git', ['rev-parse', '--show-superproject-working-tree'], {
        cwd: probeCwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 5000,
      }).trim();
    } catch (error) {
      completed = depth === 0 && isDefinitiveNonGitError(error);
      break;
    }
    if (!superRoot) {
      completed = true;
      break;
    }
    anchor = superRoot;
    probeCwd = superRoot;
  }

  if (completed) {
    if (superprojectCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
      const oldest = superprojectCacheMap.keys().next().value;
      if (oldest !== undefined) superprojectCacheMap.delete(oldest);
    }
    superprojectCacheMap.set(cacheKey, anchor);
  }
  return anchor;
}

/**
 * Resolve the state-anchor root for an optional worktreeRoot argument.
 *
 * Many callers pass a raw cwd as `worktreeRoot` (e.g. hooks forwarding
 * `process.cwd()`). When that cwd is inside a git submodule we climb to the
 * outermost superproject so `.nord/` anchors to the monorepo root rather than
 * the submodule (#3349).
 *
 * Crucially, when the provided dir is NOT inside a submodule the path is used
 * VERBATIM (the historical contract) — it is NOT resolved up to its git
 * toplevel. Callers that pass an explicit directory (including tests that
 * isolate state under a per-process subdir of the repo) rely on it being the
 * literal `.nord` base; resolving such a subdir up to the repo root would
 * collapse separately-scoped state dirs into one and corrupt them.
 */
function resolveStateAnchorRoot(worktreeRoot?: string): string {
  if (worktreeRoot) return resolveSuperprojectRoot(worktreeRoot) || worktreeRoot;
  return getWorktreeRoot() || process.cwd();
}

/**
 * Get the literal git toplevel for a directory: `git rev-parse --show-toplevel`
 * with NO submodule→superproject climb. Returns null if not in a git repository.
 *
 * SECURITY: this is the correct primitive for path-restriction / containment
 * checks. A tool operating inside a submodule must be confined to that submodule
 * working tree, not the parent superproject. Use this — NOT getWorktreeRoot() —
 * for boundary validation (getWorktreeRoot climbs to the superproject for state
 * anchoring and would widen the boundary across submodule borders; see #3349
 * and the Codex review on PR #3350).
 */
export function getGitTopLevel(cwd?: string): string | null {
  const effectiveCwd = cwd || process.cwd();

  // Return cached value if present (LRU: move to end on access)
  if (toplevelCacheMap.has(effectiveCwd)) {
    const root = toplevelCacheMap.get(effectiveCwd)!;
    toplevelCacheMap.delete(effectiveCwd);
    toplevelCacheMap.set(effectiveCwd, root);
    return root || null;
  }

  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: effectiveCwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();

    if (toplevelCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
      const oldest = toplevelCacheMap.keys().next().value;
      if (oldest !== undefined) toplevelCacheMap.delete(oldest);
    }
    toplevelCacheMap.set(effectiveCwd, root);
    return root;
  } catch {
    // Not in a git repository - do NOT cache so a later git init re-detects.
    return null;
  }
}

/**
 * Get the state-anchor "worktree root" for a directory.
 *
 * When cwd is inside a git submodule this climbs to the outermost superproject
 * working tree so `.nord/` state anchors to the monorepo root rather than
 * polluting the submodule working tree (#3349). For normal repos and linked
 * worktrees (no superproject) it returns the literal git toplevel unchanged.
 * Returns null if not in a git repository.
 *
 * SECURITY: do NOT use this for path-restriction / containment checks — the
 * submodule climb widens the boundary across submodule borders. Use
 * getGitTopLevel() for confinement.
 */
export function getWorktreeRoot(cwd?: string): string | null {
  const effectiveCwd = cwd || process.cwd();

  // Return cached value if present (LRU: move to end on access)
  if (worktreeCacheMap.has(effectiveCwd)) {
    const root = worktreeCacheMap.get(effectiveCwd)!;
    // Refresh insertion order for LRU eviction
    worktreeCacheMap.delete(effectiveCwd);
    worktreeCacheMap.set(effectiveCwd, root);
    return root || null;
  }

  // Prefer the superproject working tree when cwd is inside a submodule (#3349);
  // otherwise the literal git toplevel.
  const root = resolveSuperprojectRoot(effectiveCwd) || getGitTopLevel(effectiveCwd);
  if (!root) {
    // Not in a git repository - do NOT cache fallback
    // so that if directory becomes a git repo later, we re-detect
    return null;
  }

  // Evict oldest entry when at capacity
  if (worktreeCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = worktreeCacheMap.keys().next().value;
    if (oldest !== undefined) {
      worktreeCacheMap.delete(oldest);
    }
  }
  worktreeCacheMap.set(effectiveCwd, root);
  return root;
}

// ============================================================================
// NORD_STATE_DIR SUPPORT (Issue #1014)
// ============================================================================

/** Track which dual-dir warnings have been logged to avoid repeated warnings */
const dualDirWarnings = new Set<string>();

/**
 * Get a stable project identifier for centralized state storage.
 *
 * Uses a hybrid strategy:
 * 1. Git remote URL hash (stable across worktrees and clones of the same repo)
 * 2. Fallback to worktree root path hash (for local-only repos without remotes)
 *
 * Format: `{dirName}-{hash}` where hash is first 16 chars of SHA-256.
 * Example: `my-project-a1b2c3d4e5f6g7h8`
 *
 * @param worktreeRoot - Optional worktree root path
 * @returns A stable project identifier string
 */
export function getProjectIdentifier(worktreeRoot?: string): string {
  // NOTE: intentionally does NOT apply the submodule→superproject climb. The
  // project identifier is a state *identity* (used for NORD_STATE_DIR centralized
  // dirs, which never live inside the working tree), and a submodule must keep
  // its OWN identity — see the "should not change identifier for submodules"
  // test. The #3349 climb applies only to the on-disk `.nord/` *location*
  // (getNordRoot's default branch), not to identity. The no-arg fallback uses
  // getGitTopLevel() (literal toplevel, no climb) so a process launched inside a
  // submodule still resolves the submodule's own identity, and findWorkspaceRoot
  // below sees the unclimbed root so an inner `.nord-workspace` marker is honored.
  const root = worktreeRoot || getGitTopLevel() || process.cwd();

  // Workspace marker can supply a stable, user-controlled identifier.
  // This wins over git remote so multi-repo workspaces have one consistent ID.
  const workspaceRoot = findWorkspaceRoot(root);
  if (workspaceRoot) {
    const cfg = readWorkspaceMarkerConfig(workspaceRoot);
    if (cfg.id && typeof cfg.id === 'string' && cfg.id.trim()) {
      const safeId = cfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const hash = createHash('sha256').update(safeId).digest('hex').slice(0, 16);
      return `${safeId}-${hash}`;
    }
    // No explicit id — derive a stable identifier from the workspace path so
    // sibling subrepos inside the same workspace share one ID.
    const hash = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16);
    const dirName = basename(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${dirName}-${hash}`;
  }

  let source: string;
  try {
    const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    source = remoteUrl || root;
  } catch {
    // No git remote (local-only repo or not a git repo) — use path
    source = root;
  }

  // For linked worktrees (created via `git worktree add`), resolve to the
  // primary repository root so all worktrees of the same repo produce the
  // same project identifier. Without this, sibling worktrees like
  // `repo.feature-x/` and `repo.feature-y/` would create separate state
  // directories despite sharing the same remote URL hash.
  let primaryRoot = root;
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    // Only resolve when --git-common-dir points to a .git directory.
    // - Linked worktrees: returns <primary>/.git → dirname gives primary root ✓
    // - Submodules: returns <super>/.git/modules/<name> → skip (wrong parent)
    // - Bare repos: returns the repo root itself (no .git suffix) → skip
    //   (dirname would go up to the parent folder, colliding sibling repos)
    const isGitDir = basename(commonDir) === '.git';
    const isSubmodule = commonDir.includes(`${sep}.git${sep}modules`);
    if (isGitDir && !isSubmodule) {
      const resolved = dirname(commonDir);
      if (resolved && resolved !== root) {
        primaryRoot = resolved;
      }
    }
  } catch {
    // Not a git repo or command failed — fall back to worktree root
  }

  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const dirName = basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${dirName}-${hash}`;
}

/**
 * Get the .nord root directory path.
 *
 * When NORD_STATE_DIR is set, returns $NORD_STATE_DIR/{project-identifier}/
 * instead of {worktree}/.nord/. This allows centralized state storage that
 * survives worktree deletion.
 *
 * @param worktreeRoot - Optional worktree root
 * @returns Absolute path to the nord root directory
 */
export function getNordRoot(worktreeRoot?: string): string {
  const customDir = process.env.NORD_STATE_DIR;
  if (customDir) {
    // Centralized state lives at $NORD_STATE_DIR/{projectId} — outside the
    // working tree — so the #3349 stray-`.nord`-in-submodule problem does not
    // apply here. Identity must NOT climb: use the literal git toplevel
    // (getGitTopLevel) for the no-arg fallback so a submodule launched without
    // an explicit worktreeRoot keeps its own centralized id rather than merging
    // into the parent project's (preserves submodule identity).
    const root = worktreeRoot || getGitTopLevel() || process.cwd();
    const projectId = getProjectIdentifier(root);
    const centralizedPath = join(customDir, projectId);

    // Log notice if both legacy .nord/ and new centralized dir exist
    const legacyPath = join(root, NordPaths.ROOT);
    const warningKey = `${legacyPath}:${centralizedPath}`;
    if (!dualDirWarnings.has(warningKey) && existsSync(legacyPath) && existsSync(centralizedPath)) {
      dualDirWarnings.add(warningKey);
      console.warn(
        `[nord] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. ` +
        `Using centralized dir. Consider migrating data from the legacy dir and removing it.`
      );
    }

    return centralizedPath;
  }

  // Workspace marker overrides git root resolution. This enables multi-repo
  // workspaces where the parent dir is not itself a git repo: all sub-repos
  // share the same .nord/ at the marker location.
  const workspaceAnchor = findWorkspaceRoot(worktreeRoot);
  if (workspaceAnchor) {
    return join(workspaceAnchor, NordPaths.ROOT);
  }

  const root = resolveStateAnchorRoot(worktreeRoot);
  return join(root, NordPaths.ROOT);
}

/**
 * Validate a transcript path to prevent arbitrary file reads.
 * Transcript files should only be read from known Claude directories.
 *
 * @param transcriptPath - The transcript path to validate
 * @returns true if path is valid, false otherwise
 */
export function isValidTranscriptPath(transcriptPath: string): boolean {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return false;
  }

  // Reject path traversal
  if (transcriptPath.includes('..')) {
    return false;
  }

  // Must be absolute
  if (!isAbsolute(transcriptPath) && !transcriptPath.startsWith('~')) {
    return false;
  }

  // Expand home directory if present
  let expandedPath = transcriptPath;
  if (transcriptPath.startsWith('~')) {
    expandedPath = join(homedir(), transcriptPath.slice(1));
  }

  // Normalize and check it's within allowed directories
  const normalized = normalize(expandedPath);
  const home = homedir();

  // Allowed: [$CLAUDE_CONFIG_DIR|~/.claude], ~/.nord/..., system temp dir
  const allowedPrefixes = [
    getClaudeConfigDir(),
    join(home, '.nord'),
    tmpdir(), // honors $TMPDIR; covers /tmp and macOS /var/folders defaults
    '/tmp',
    '/var/folders', // macOS temp
  ];

  return allowedPrefixes.some((prefix) => {
    const rel = relative(prefix, normalized);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}


/**
 * Validate that a workingDirectory is within the trusted git top-level.
 * The trusted root is derived from process.cwd(), NOT from user input.
 *
 * Always returns a git top-level — never a subdirectory.
 * This prevents .nord/state/ from being created in subdirectories (#576)
 * without widening submodule launches to their superproject.
 *
 * @param workingDirectory - User-supplied working directory
 * @returns The validated worktree root
 * @throws Error if workingDirectory is outside trusted root
 */
export function validateWorkingDirectory(workingDirectory?: string): string {
  const trustedRoot = getGitTopLevel(process.cwd()) || process.cwd();

  if (!workingDirectory) {
    return trustedRoot;
  }

  // Resolve to absolute
  const resolved = resolve(workingDirectory);

  let trustedRootReal: string;
  try {
    trustedRootReal = realpathSync(trustedRoot);
  } catch {
    trustedRootReal = trustedRoot;
  }

  // Try to resolve the provided directory to its literal git top-level.
  const providedRoot = getGitTopLevel(resolved);

  if (providedRoot) {
    // Git resolution succeeded — require exact worktree identity.
    let providedRootReal: string;
    try {
      providedRootReal = realpathSync(providedRoot);
    } catch {
      throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
    }

    if (providedRootReal !== trustedRootReal) {
      console.error('[worktree] workingDirectory resolved to different git worktree root, using trusted root', {
        workingDirectory: resolved,
        providedRoot: providedRootReal,
        trustedRoot: trustedRootReal,
      });
      return trustedRoot;
    }

    return providedRoot;
  }

  // Git resolution failed (lock contention, env issues, non-repo dir).
  // Validate that the raw directory is under the trusted root before falling
  // back — otherwise reject it as truly outside (#576).
  let resolvedReal: string;
  try {
    resolvedReal = realpathSync(resolved);
  } catch {
    throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
  }

  const rel = relative(trustedRootReal, resolvedReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`workingDirectory '${workingDirectory}' is outside the trusted worktree root '${trustedRoot}'.`);
  }

  // Directory is under trusted root but git failed — return trusted root,
  // never the subdirectory, to prevent .nord/ creation in subdirs (#576).
  return trustedRoot;
}
