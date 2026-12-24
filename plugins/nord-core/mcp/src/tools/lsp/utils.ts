/**
 * LSP Utilities
 *
 * Helper functions for formatting LSP diagnostics.
 */

import type { Diagnostic, Range } from './client.js';

/**
 * Diagnostic severity names
 */
const SEVERITY_NAMES: Record<number, string> = {
  1: 'Error',
  2: 'Warning',
  3: 'Information',
  4: 'Hint'
};

/**
 * Format a position for display
 */
export function formatPosition(line: number, character: number): string {
  return `${line + 1}:${character + 1}`;
}

/**
 * Format a range for display
 */
export function formatRange(range: Range): string {
  const start = formatPosition(range.start.line, range.start.character);
  const end = formatPosition(range.end.line, range.end.character);
  return start === end ? start : `${start}-${end}`;
}

/**
 * Format diagnostics
 */
export function formatDiagnostics(diagnostics: Diagnostic[], filePath?: string): string {
  if (diagnostics.length === 0) return 'No diagnostics';

  const lines = diagnostics.map(diag => {
    const severity = SEVERITY_NAMES[diag.severity || 1] || 'Unknown';
    const range = formatRange(diag.range);
    const source = diag.source ? `[${diag.source}]` : '';
    const code = diag.code ? ` (${diag.code})` : '';
    const location = filePath ? `${filePath}:${range}` : range;

    return `${severity}${code}${source}: ${diag.message}\n  at ${location}`;
  });

  return lines.join('\n\n');
}
