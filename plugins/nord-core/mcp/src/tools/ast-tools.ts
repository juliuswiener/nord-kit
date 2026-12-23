/**
 * AST Tools using ast-grep
 *
 * Provides AST-aware code search and transformation:
 * - Pattern matching with meta-variables ($VAR, $$$)
 * - Code replacement while preserving structure
 * - Support for 25+ programming languages
 */

import { z } from "zod";
import { readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { join, extname, resolve, normalize, relative, isAbsolute } from "path";
import { createRequire } from "module";
import { getGitTopLevel } from "../lib/worktree-paths.js";
import { isToolPathRestricted } from "../lib/security-config.js";

// Dynamic import for @ast-grep/napi
// Graceful degradation: if the module is not available (e.g., in bundled/plugin context),
// tools will return a helpful error message instead of crashing
//
// IMPORTANT: Uses createRequire() (CJS resolution) instead of dynamic import() (ESM resolution)
// because ESM resolution does NOT respect NODE_PATH or Module._initPaths().
//
// In the MCP server plugin context @ast-grep/napi MUST be installed globally
// (`npm install -g @ast-grep/napi`); it is resolved via the NODE_PATH that the
// bundle's startup banner derives from `npm root -g`. The plugin payload ships
// no node_modules of its own, so without that global install these tools are
// dead on every machine — which is exactly what was measured on 2026-08-10,
// where the package was present in the source repo and nowhere else.
// See docs/TOOL-MAP.md §3 and TOOLING.md.
let sgModule: typeof import("@ast-grep/napi") | null = null;
let sgLoadFailed = false;
let sgLoadError = '';

async function getSgModule(): Promise<typeof import("@ast-grep/napi") | null> {
  if (sgLoadFailed) {
    return null;
  }
  if (!sgModule) {
    try {
      // Use createRequire for CJS-style resolution (respects NODE_PATH)
      const require = createRequire(import.meta.url || __filename || process.cwd() + '/');
      sgModule = require("@ast-grep/napi") as typeof import("@ast-grep/napi");
    } catch {
      // Fallback to dynamic import for pure ESM environments
      try {
        sgModule = await import("@ast-grep/napi");
      } catch (error) {
        sgLoadFailed = true;
        sgLoadError = error instanceof Error ? error.message : String(error);
        return null;
      }
    }
  }
  return sgModule;
}

/**
 * Validate that a tool path is within the project root boundary.
 * Only enforced when NORD_RESTRICT_TOOL_PATHS=true.
 *
 * @param inputPath - The path parameter from tool invocation
 * @returns The resolved absolute path
 * @throws Error if path is outside project root when restriction is enabled
 */
export function validateToolPath(inputPath: string): string {
  const resolved = resolve(inputPath);

  if (!isToolPathRestricted()) {
    return resolved;
  }

  // Use the literal git toplevel (not the superproject-climbing getWorktreeRoot)
  // so a tool inside a submodule stays confined to that submodule (#3349 / PR #3350).
  const projectRoot = getGitTopLevel() || process.cwd();
  const normalizedRoot = normalize(projectRoot);
  const normalizedPath = normalize(resolved);

  const rel = relative(normalizedRoot, normalizedPath);

  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Path restricted: '${inputPath}' is outside the project root '${projectRoot}'. ` +
        `Disable via security.restrictToolPaths in .claude/nord.jsonc or unset NORD_SECURITY.`,
    );
  }

  return resolved;
}

/**
 * Convert lowercase language string to ast-grep Lang enum value
 * This provides type-safe language conversion without using 'as any'
 */
function toLangEnum(
  sg: typeof import("@ast-grep/napi"),
  language: string,
): import("@ast-grep/napi").Lang {
  const langMap: Record<string, import("@ast-grep/napi").Lang> = {
    javascript: sg.Lang.JavaScript,
    typescript: sg.Lang.TypeScript,
    tsx: sg.Lang.Tsx,
    python: sg.Lang.Python,
    ruby: sg.Lang.Ruby,
    go: sg.Lang.Go,
    rust: sg.Lang.Rust,
    java: sg.Lang.Java,
    kotlin: sg.Lang.Kotlin,
    swift: sg.Lang.Swift,
    c: sg.Lang.C,
    cpp: sg.Lang.Cpp,
    csharp: sg.Lang.CSharp,
    html: sg.Lang.Html,
    css: sg.Lang.Css,
    json: sg.Lang.Json,
    yaml: sg.Lang.Yaml,
  };

  const lang = langMap[language];
  if (!lang) {
    throw new Error(
      `Language "${language}" is not available in this @ast-grep/napi build. ` +
        `Available: ${availableLanguages(sg).join(", ")}. ` +
        `The others need a separate @ast-grep/lang-* package registered via registerDynamicLanguage().`,
    );
  }
  return lang;
}

/**
 * Which languages the installed @ast-grep/napi can actually parse.
 *
 * The set is version-dependent, and the difference is not cosmetic — measured
 * 2026-08-10:
 *
 *   0.31.1 (what package.json pins)  24 languages, incl. Go, Python, Rust
 *   0.45.1 (what `npm i -g @ast-grep/napi` gives you today)   5: Html, JavaScript, Tsx, Css, TypeScript
 *
 * From 0.45 the grammars moved into separate `@ast-grep/lang-*` packages that
 * must be registered via registerDynamicLanguage(). So a plain unpinned global
 * install silently removes 19 languages, and every affected call used to come
 * back as "No matches found" rather than as an error. Pin the global install to
 * the version package.json declares.
 *
 * Read the available set off the module instead of hardcoding a second list,
 * which would rot on the next version either way.
 */
function availableLanguages(sg: typeof import("@ast-grep/napi")): string[] {
  return Object.getOwnPropertyNames(sg.Lang ?? {})
    .map((k) => k.toLowerCase())
    .sort();
}

export interface AstToolDefinition<T extends z.ZodRawShape> {
  name: string;
  description: string;
  schema: T;
  handler: (
    args: z.infer<z.ZodObject<T>>,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

/**
 * Supported languages for AST analysis
 * Maps to ast-grep language identifiers
 */
export const SUPPORTED_LANGUAGES: [string, ...string[]] = [
  "javascript",
  "typescript",
  "tsx",
  "python",
  "ruby",
  "go",
  "rust",
  "java",
  "kotlin",
  "swift",
  "c",
  "cpp",
  "csharp",
  "html",
  "css",
  "json",
  "yaml",
];

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/**
 * Map file extensions to ast-grep language identifiers
 */
const EXT_TO_LANG: Record<string, string> = {
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".rb": "ruby",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
};

/** Most files one call looks at. */
const MAX_FILES = 1000;

/**
 * Get files matching the language in a directory
 */
function getFilesForLanguage(
  dirPath: string,
  language: string,
): { files: string[]; capNote: string } {
  const files: string[] = [];
  const extensions = Object.entries(EXT_TO_LANG)
    .filter(([_, lang]) => lang === language)
    .map(([ext]) => ext);

  function walk(dir: string) {
    if (files.length > MAX_FILES) return;

    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (files.length > MAX_FILES) return;

        const fullPath = join(dir, entry.name);

        // Skip common non-source directories
        if (entry.isDirectory()) {
          if (
            ![
              "node_modules",
              ".git",
              "dist",
              "build",
              "__pycache__",
              ".venv",
              "venv",
            ].includes(entry.name)
          ) {
            walk(fullPath);
          }
        } else if (entry.isFile()) {
          const ext = extname(entry.name).toLowerCase();
          if (extensions.includes(ext)) {
            files.push(fullPath);
          }
        }
      }
    } catch {
      // Ignore permission errors
    }
  }

  const resolvedPath = resolve(dirPath);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolvedPath);
  } catch (err) {
    throw new Error(`Cannot access path "${resolvedPath}": ${(err as Error).message}`);
  }

  if (stat.isFile()) {
    return { files: [resolvedPath], capNote: "" };
  }

  walk(resolvedPath);
  if (files.length <= MAX_FILES) return { files, capNote: "" };
  return {
    files: files.slice(0, MAX_FILES),
    capNote: `\n\nStopped at the limit of ${MAX_FILES} files: the rest of ${dirPath} was not looked at. Narrow the path.`,
  };
}

/**
 * Format a match result for display
 */
function formatMatch(
  filePath: string,
  matchText: string,
  startLine: number,
  endLine: number,
  context: number,
  fileContent: string,
): string {
  const lines = fileContent.split("\n");
  const contextStart = Math.max(0, startLine - context - 1);
  const contextEnd = Math.min(lines.length, endLine + context);

  const contextLines = lines.slice(contextStart, contextEnd);
  const numberedLines = contextLines.map((line, i) => {
    const lineNum = contextStart + i + 1;
    const isMatch = lineNum >= startLine && lineNum <= endLine;
    const prefix = isMatch ? ">" : " ";
    return `${prefix} ${lineNum.toString().padStart(4)}: ${line}`;
  });

  return `${filePath}:${startLine}\n${numberedLines.join("\n")}`;
}

/**
 * AST Grep Search Tool - Find code patterns using AST matching
 */
export const astGrepSearchTool: AstToolDefinition<{
  pattern: z.ZodString;
  language: z.ZodEnum<[string, ...string[]]>;
  path: z.ZodOptional<z.ZodString>;
  context: z.ZodOptional<z.ZodNumber>;
  maxResults: z.ZodOptional<z.ZodNumber>;
}> = {
  name: "ast_grep_search",
  description: `Search for code patterns using AST matching. More precise than text search.

Use meta-variables in patterns:
- $NAME - matches any single AST node (identifier, expression, etc.)
- $$$ARGS - matches multiple nodes (for function arguments, list items, etc.)

Examples:
- "function $NAME($$$ARGS)" - find all function declarations
- "console.log($MSG)" - find all console.log calls
- "if ($COND) { $$$BODY }" - find all if statements
- "$X === null" - find null equality checks
- "import $$$IMPORTS from '$MODULE'" - find imports

Note: Patterns must be valid AST nodes for the language.`,
  schema: {
    pattern: z
      .string()
      .describe("AST pattern with meta-variables ($VAR, $$$VARS)"),
    language: z.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
    path: z
      .string()
      .optional()
      .describe("Directory or file to search (default: current directory)"),
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe("Lines of context around matches (default: 2)"),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum results to return (default: 20)"),
  },
  handler: async (args) => {
    const {
      pattern,
      language,
      path = ".",
      context = 2,
      maxResults = 20,
    } = args;

    try {
      const validatedPath = validateToolPath(path);

      const sg = await getSgModule();
      if (!sg) {
        return {
          content: [
            {
              type: "text" as const,
              text: `@ast-grep/napi is not available. Install it with: npm install -g @ast-grep/napi\nError: ${sgLoadError}`,
            },
          ],
        };
      }
      const { files, capNote } = getFilesForLanguage(validatedPath, language);

      if (files.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No ${language} files found in ${path}`,
            },
          ],
        };
      }

      // Resolve the language ONCE, outside the loop. It used to be resolved per
      // file inside the try/catch below, so an unavailable language threw on
      // every file and was swallowed every time — the tool then reported
      // "Searched 10 go file(s) / No matches found", which reads as a valid
      // answer rather than as "this build cannot parse Go".
      let langEnum: import("@ast-grep/napi").Lang;
      try {
        langEnum = toLangEnum(sg, language);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }

      const results: string[] = [];
      let totalMatches = 0;
      let parseFailures = 0;

      for (const filePath of files) {
        if (totalMatches >= maxResults) break;

        try {
          const content = readFileSync(filePath, "utf-8");
          const root = sg.parse(langEnum, content).root();
          const matches = root.findAll(pattern);

          for (const match of matches) {
            if (totalMatches >= maxResults) break;

            const range = match.range();
            const startLine = range.start.line + 1;
            const endLine = range.end.line + 1;

            results.push(
              formatMatch(
                filePath,
                match.text(),
                startLine,
                endLine,
                context,
                content,
              ),
            );
            totalMatches++;
          }
        } catch {
          // Skip files that fail to parse, but keep count: "nothing matched" and
          // "nothing could be read" are different answers and must not look alike.
          parseFailures++;
        }
      }

      if (results.length === 0) {
        if (parseFailures === files.length) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Could not parse any of the ${files.length} ${language} file(s) in ${path}. This is a parser failure, not an empty result — the pattern was never evaluated.`,
              },
            ],
          };
        }
        const skipped =
          parseFailures > 0
            ? `\n${parseFailures} of them could not be parsed and were skipped.`
            : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `No matches found for pattern: ${pattern}\n\nSearched ${files.length} ${language} file(s) in ${path}${skipped}${capNote}\n\nTip: Ensure the pattern is a valid AST node. For example:\n- Use "function $NAME" not just "$NAME"\n- Use "console.log($X)" not "console.log"`,
            },
          ],
        };
      }

      const header = `Found ${totalMatches} match(es) in ${files.length} file(s)\nPattern: ${pattern}\n\n`;
      return {
        content: [
          {
            type: "text" as const,
            text: header + results.join("\n\n---\n\n") + capNote,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error in AST search: ${error instanceof Error ? error.message : String(error)}\n\nCommon issues:\n- Pattern must be a complete AST node\n- Language must match file type\n- Check that @ast-grep/napi is installed`,
          },
        ],
      };
    }
  },
};

/** $NAME, $$NAME, $$$NAME and a bare $$$, as ast-grep writes meta-variables. */
const META_VAR = /\$\$\$([A-Z_][A-Z0-9_]*)?|\$\$?([A-Z_][A-Z0-9_]*)/g;

/**
 * The replacement text for one match. Throws on a variable the match did not
 * capture: left in place it would be written into the file instead of the code
 * it stands for.
 */
function fillReplacement(
  replacement: string,
  match: import("@ast-grep/napi").SgNode,
  source: string,
  multiNames: Set<string>,
): string {
  return replacement.replace(META_VAR, (token, multi?: string, single?: string) => {
    if (multi && multiNames.has(multi)) {
      // The source from the first captured node to the last, separators included.
      const nodes = match.getMultipleMatches(multi);
      if (nodes.length === 0) return "";
      return source.slice(nodes[0].range().start.index, nodes[nodes.length - 1].range().end.index);
    }
    const node = single ? match.getMatch(single) : null;
    if (!node) {
      throw new Error(`nothing written: the replacement uses ${token}, which the pattern does not capture`);
    }
    return node.text();
  });
}

/**
 * AST Grep Replace Tool - Replace code patterns using AST matching
 */
export const astGrepReplaceTool: AstToolDefinition<{
  pattern: z.ZodString;
  replacement: z.ZodString;
  language: z.ZodEnum<[string, ...string[]]>;
  path: z.ZodOptional<z.ZodString>;
  dryRun: z.ZodOptional<z.ZodBoolean>;
}> = {
  name: "ast_grep_replace",
  description: `Replace code patterns using AST matching. Preserves matched content via meta-variables.

Use meta-variables in both pattern and replacement:
- $NAME in pattern captures a node, use $NAME in replacement to insert it
- $$$ARGS captures multiple nodes

Examples:
- Pattern: "console.log($MSG)" → Replacement: "logger.info($MSG)"
- Pattern: "var $NAME = $VALUE" → Replacement: "const $NAME = $VALUE"
- Pattern: "$OBJ.forEach(($ITEM) => { $$$BODY })" → Replacement: "for (const $ITEM of $OBJ) { $$$BODY }"

IMPORTANT: dryRun=true (default) only previews changes. Set dryRun=false to apply.`,
  schema: {
    pattern: z.string().describe("Pattern to match"),
    replacement: z
      .string()
      .describe("Replacement pattern (use same meta-variables)"),
    language: z.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
    path: z
      .string()
      .optional()
      .describe("Directory or file to search (default: current directory)"),
    dryRun: z
      .boolean()
      .optional()
      .describe("Preview only, don't apply changes (default: true)"),
  },
  handler: async (args) => {
    const { pattern, replacement, language, path = ".", dryRun = true } = args;

    try {
      const validatedPath = validateToolPath(path);

      const sg = await getSgModule();
      if (!sg) {
        return {
          content: [
            {
              type: "text" as const,
              text: `@ast-grep/napi is not available. Install it with: npm install -g @ast-grep/napi\nError: ${sgLoadError}`,
            },
          ],
        };
      }
      const { files, capNote } = getFilesForLanguage(validatedPath, language);

      if (files.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No ${language} files found in ${path}`,
            },
          ],
        };
      }

      // Same hoist as in ast_grep_search: an unavailable language must fail once
      // and say so, not be swallowed per file and reported as "0 replacements".
      let langEnum: import("@ast-grep/napi").Lang;
      try {
        langEnum = toLangEnum(sg, language);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }

      const multiNames = new Set(
        Array.from(pattern.matchAll(META_VAR), (m) => m[1]).filter(Boolean),
      );

      // Everything is computed before anything is written: a replacement that
      // cannot be filled in must leave every file as it was.
      const plans: {
        file: string;
        content: string;
        changes: { before: string; after: string; line: number }[];
      }[] = [];
      const notUtf8: string[] = [];
      let parseFailures = 0;
      let nested = 0;

      for (const filePath of files) {
        let content: string;
        let matches: import("@ast-grep/napi").SgNode[];
        let bytes: Buffer;
        try {
          bytes = readFileSync(filePath);
          content = bytes.toString("utf-8");
          matches = sg.parse(langEnum, content).root().findAll(pattern);
        } catch {
          parseFailures++;
          continue;
        }
        if (matches.length === 0) continue;
        // Decoding replaced bytes it could not read: writing would destroy them.
        if (!Buffer.from(content, "utf-8").equals(bytes)) {
          notUtf8.push(filePath);
          continue;
        }

        // A match inside one that is being replaced has no place left of its own.
        const outer = matches
          .map((match) => ({ match, range: match.range() }))
          .sort((a, b) => a.range.start.index - b.range.start.index || b.range.end.index - a.range.end.index);
        let newContent = "";
        let copied = 0;
        const changes: { before: string; after: string; line: number }[] = [];
        for (const { match, range } of outer) {
          if (range.start.index < copied) {
            nested++;
            continue;
          }
          const after = fillReplacement(replacement, match, content, multiNames);
          newContent += content.slice(copied, range.start.index) + after;
          copied = range.end.index;
          changes.push({ before: match.text(), after, line: range.start.line + 1 });
        }
        newContent += content.slice(copied);
        plans.push({ file: filePath, content: newContent, changes });
      }

      const changes: { file: string; before: string; after: string; line: number }[] = [];
      const notWritten: string[] = [];
      let changedFiles = 0;
      for (const plan of plans) {
        if (!dryRun) {
          try {
            writeFileSync(plan.file, plan.content, "utf-8");
          } catch (error) {
            notWritten.push(`${plan.file}: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
        }
        changedFiles++;
        for (const change of plan.changes) changes.push({ file: plan.file, ...change });
      }

      const notes =
        (notWritten.length ? `\n\nNot written (${notWritten.length} file(s)):\n${notWritten.join("\n")}` : "") +
        (notUtf8.length ? `\n\nLeft as they are, not UTF-8:\n${notUtf8.join("\n")}` : "") +
        (nested ? `\n\n${nested} nested match(es) inside a replaced one were not replaced; run again to reach them.` : "") +
        (parseFailures ? `\n\n${parseFailures} file(s) could not be read or parsed and were skipped.` : "") +
        capNote;

      if (changes.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                (notWritten.length || notUtf8.length
                  ? "NOTHING WRITTEN"
                  : `No matches found for pattern: ${pattern}\n\nSearched ${files.length} ${language} file(s) in ${path}`) +
                notes,
            },
          ],
        };
      }

      const mode = dryRun ? "DRY RUN (no changes applied)" : "CHANGES APPLIED";
      const header = `${mode}\n\nFound ${changes.length} replacement(s) in ${changedFiles} file(s)\nPattern: ${pattern}\nReplacement: ${replacement}\n\n`;

      const changeList = changes
        .slice(0, 50)
        .map((c) => `${c.file}:${c.line}\n  - ${c.before}\n  + ${c.after}`)
        .join("\n\n");

      const footer =
        changes.length > 50
          ? `\n\n... and ${changes.length - 50} more changes`
          : "";

      return {
        content: [
          {
            type: "text" as const,
            text:
              header +
              changeList +
              footer +
              notes +
              (dryRun ? "\n\nTo apply changes, run with dryRun: false" : ""),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error in AST replace: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
      };
    }
  },
};

/**
 * Get all AST tool definitions
 */
export const astTools = [astGrepSearchTool, astGrepReplaceTool];
