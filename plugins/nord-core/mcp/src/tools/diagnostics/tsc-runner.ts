/**
 * TypeScript Compiler Diagnostics Runner
 *
 * Executes `tsc --noEmit` to get project-level type checking diagnostics.
 */

import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export interface TscDiagnostic {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface TscResult {
  success: boolean;
  diagnostics: TscDiagnostic[];
  errorCount: number;
  warningCount: number;
}

/**
 * Run TypeScript compiler diagnostics on a directory
 * @param directory - Project directory containing tsconfig.json
 * @returns Result with diagnostics, error count, and warning count
 */
export function runTscDiagnostics(directory: string): TscResult {
  const tsconfigPath = join(directory, 'tsconfig.json');

  if (!existsSync(tsconfigPath)) {
    return {
      success: true,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0
    };
  }

  // With "references" the root project often has no files of its own, and plain
  // --noEmit then checks nothing and succeeds: only --build follows them.
  // ponytail: --build leaves the usual .tsbuildinfo behind, --noEmit or not.
  const args = hasReferences(tsconfigPath)
    ? ['--build', '--noEmit', '--pretty', 'false']
    : ['--noEmit', '--pretty', 'false'];

  try {
    execFileSync('tsc', args, {
      cwd: directory,
      encoding: 'utf-8',
      stdio: 'pipe'
    });
    return {
      success: true,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0
    };
  } catch (error: any) {
    const output = `${error.stdout || ''}${error.stderr || ''}`;
    const result = parseTscOutput(output);
    // A failed run we cannot read an error out of has not checked anything.
    if (result.errorCount === 0) {
      throw new Error(`not checked: tsc failed without a readable error: ${output.trim().slice(0, 2000) || error.message}`);
    }
    return result;
  }
}

/** Whether the tsconfig (JSON with comments) lists project references. */
function hasReferences(tsconfigPath: string): boolean {
  const json = readFileSync(tsconfigPath, 'utf-8')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, text) => text ?? '');
  return /"references"\s*:\s*\[\s*\{/.test(json);
}

/**
 * Parse TypeScript compiler output into structured diagnostics
 * Format: file(line,col): error TS1234: message
 */
function parseTscOutput(output: string): TscResult {
  const diagnostics: TscDiagnostic[] = [];

  // Errors about the project as a whole name no file: "error TS2688: ..."
  for (const match of output.matchAll(/^(error|warning)\s+(TS\d+):\s+(.+)$/gm)) {
    diagnostics.push({
      file: '(project)',
      line: 0,
      column: 0,
      severity: match[1] as 'error' | 'warning',
      code: match[2],
      message: match[3]
    });
  }

  // Parse tsc output format: file(line,col): error TS1234: message
  const regex = /^(.+)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/gm;
  let match;

  while ((match = regex.exec(output)) !== null) {
    diagnostics.push({
      file: match[1],
      line: parseInt(match[2], 10),
      column: parseInt(match[3], 10),
      severity: match[4] as 'error' | 'warning',
      code: match[5],
      message: match[6]
    });
  }

  const errorCount = diagnostics.filter(d => d.severity === 'error').length;
  const warningCount = diagnostics.filter(d => d.severity === 'warning').length;

  return {
    success: errorCount === 0,
    diagnostics,
    errorCount,
    warningCount
  };
}
