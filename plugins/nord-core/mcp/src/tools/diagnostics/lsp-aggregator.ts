/**
 * LSP Aggregator - Fallback strategy for directory diagnostics
 *
 * When tsc is not available or not suitable, iterate through files
 * and collect LSP diagnostics for each.
 */

import { readdirSync, statSync } from 'fs';
import { join, extname } from 'path';
import { lspClientManager, getServerForFile } from '../lsp/index.js';
import type { Diagnostic } from '../lsp/index.js';
import { LSP_DIAGNOSTICS_WAIT_MS } from './index.js';

export interface LspDiagnosticWithFile {
  file: string;
  diagnostic: Diagnostic;
}

export interface LspAggregationResult {
  success: boolean;
  diagnostics: LspDiagnosticWithFile[];
  errorCount: number;
  warningCount: number;
  filesChecked: number;
  skippedFiles: Array<{ file: string; reason: string }>;
  installHints: string[]; // deduplicated, insertion order preserved
  notes?: string[];
}

/**
 * Recursively find files with given extensions
 */
function findFiles(directory: string, extensions: string[], ignoreDirs: string[] = []): string[] {
  const results: string[] = [];
  const ignoreDirSet = new Set(ignoreDirs);

  function walk(dir: string) {
    try {
      const entries = readdirSync(dir);

      for (const entry of entries) {
        const fullPath = join(dir, entry);

        try {
          const stat = statSync(fullPath);

          if (stat.isDirectory()) {
            // Skip ignored directories
            if (!ignoreDirSet.has(entry)) {
              walk(fullPath);
            }
          } else if (stat.isFile()) {
            const ext = extname(fullPath);
            if (extensions.includes(ext)) {
              results.push(fullPath);
            }
          }
        } catch (_error) {
          // Skip files/dirs we can't access
          continue;
        }
      }
    } catch (_error) {
      // Skip directories we can't read
      return;
    }
  }

  walk(directory);
  return results;
}

/**
 * Run LSP diagnostics on all TypeScript/JavaScript files in a directory
 * @param directory - Project directory to scan
 * @param extensions - File extensions to check
 * @returns Aggregated diagnostics from all files
 */
export async function runLspAggregatedDiagnostics(
  directory: string,
  extensions: string[] = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
): Promise<LspAggregationResult> {
  // findFiles() swallows read errors: without this a wrong path would be an empty, clean directory.
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Directory not found: ${directory}; nothing was checked`);
  }

  // Find all matching files
  const files = findFiles(directory, extensions, ['node_modules', 'dist', 'build', '.git']);

  const allDiagnostics: LspDiagnosticWithFile[] = [];
  let filesChecked = 0;
  const skippedFiles: Array<{ file: string; reason: string }> = [];
  const installHintSet = new Set<string>();
  const notes = new Set<string>();
  // A silent server must not cost the full wait for every further file.
  let unanswered = 0;

  for (const file of files) {
    // Guards future callers passing custom extensions with no registered LSP; redundant under default extension list.
    if (!getServerForFile(file)) {
      skippedFiles.push({ file, reason: 'no language server registered for extension' });
      continue;
    }

    try {
      await lspClientManager.runWithClientLease(file, async (client) => {
        // Pull or push, whichever the server honours; LSP_DIAGNOSTICS_WAIT_MS bounds the push wait.
        const { diagnostics, unchecked } = await client.diagnose(file, unanswered < 2 ? LSP_DIAGNOSTICS_WAIT_MS : 300);
        if (client.unwatchedNote) notes.add(client.unwatchedNote.trim());
        if (unchecked && diagnostics.length === 0) {
          unanswered++;
          skippedFiles.push({ file, reason: unchecked });
          return;
        }
        unanswered = 0;

        // Add to aggregated results
        for (const diagnostic of diagnostics) {
          allDiagnostics.push({
            file,
            diagnostic
          });
        }

        // Must remain the last statement in the lease callback to preserve filesChecked + skippedFiles.length === files.length.
        filesChecked++;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Regex pinned to throw at src/tools/lsp/client.ts:186 — keep header literal in formatLspResult in sync.
      const match = message.match(/^Language server '([^']+)' not found\.\nInstall with: (.+)$/s);
      if (match) {
        installHintSet.add(match[2].trim());
        skippedFiles.push({ file, reason: `missing language server: ${match[1]}` });
      } else {
        skippedFiles.push({ file, reason: message });
      }
    }
  }

  // Count errors and warnings
  const errorCount = allDiagnostics.filter(d => d.diagnostic.severity === 1).length;
  const warningCount = allDiagnostics.filter(d => d.diagnostic.severity === 2).length;
  const installHints = Array.from(installHintSet);
  const allFilesSkipped = filesChecked === 0 && files.length > 0;

  return {
    success: errorCount === 0 && !allFilesSkipped && filesChecked > 0,
    diagnostics: allDiagnostics,
    errorCount,
    warningCount,
    filesChecked,
    skippedFiles,
    installHints,
    notes: Array.from(notes),
  };
}
