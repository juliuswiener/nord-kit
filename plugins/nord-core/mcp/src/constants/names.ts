/**
 * Shared Constants Registry
 *
 * Canonical string constants for tool categories.
 * Eliminates scattered string literals across the codebase.
 */

// Tool categories
export const TOOL_CATEGORIES = {
  LSP: 'lsp',
  CUSTOM: 'custom',
  INTEROP: 'interop',
  CODEX: 'codex',
  GEMINI: 'gemini',
  ANTIGRAVITY: 'antigravity',
} as const;
export type ToolCategory = typeof TOOL_CATEGORIES[keyof typeof TOOL_CATEGORIES];
