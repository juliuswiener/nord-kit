/**
 * lsp_diagnostics - errors, warnings and hints of a real language server for one file
 */

import { z } from 'zod';
import { lspClientManager, getServerForFile, formatDiagnostics } from './lsp/index.js';
import { ToolDefinition } from './types.js';

/**
 * Helper to handle LSP errors gracefully.
 * Uses runWithClientLease to protect the client from idle eviction
 * while the operation is in flight.
 */
async function withLspClient<T>(
  filePath: string,
  operation: string,
  fn: (client: NonNullable<Awaited<ReturnType<typeof lspClientManager.getClientForFile>>>) => Promise<T>
): Promise<{ isError?: true; content: Array<{ type: 'text'; text: string }> }> {
  try {
    // Pre-check: is there a server for this file type?
    const serverConfig = getServerForFile(filePath);
    if (!serverConfig) {
      return {
        isError: true as const,
        content: [{
          type: 'text' as const,
          text: `No language server available for file type: ${filePath}`
        }]
      };
    }

    const result = await lspClientManager.runWithClientLease(filePath, async (client) => {
      return `${await fn(client)}${client.unwatchedNote}`;
    });
    return {
      content: [{
        type: 'text' as const,
        text: String(result)
      }]
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Surface install hints for missing servers
    if (message.includes('not found')) {
      return {
        isError: true as const,
        content: [{
          type: 'text' as const,
          text: `${message}`
        }]
      };
    }
    return {
      isError: true as const,
      content: [{
        type: 'text' as const,
        text: `Error in ${operation}: ${message}`
      }]
    };
  }
}

/**
 * LSP Diagnostics Tool - Get errors, warnings, and hints
 */
export const lspDiagnosticsTool: ToolDefinition<{
  file: z.ZodString;
  severity: z.ZodOptional<z.ZodEnum<['error', 'warning', 'info', 'hint']>>;
}> = {
  name: 'lsp_diagnostics',
  description: 'Get language server diagnostics (errors, warnings, hints) for a file. Useful for finding issues without running the compiler.',
  schema: {
    file: z.string().describe('Path to the source file'),
    severity: z.enum(['error', 'warning', 'info', 'hint']).optional().describe('Filter by severity level')
  },
  handler: async (args) => {
    const { file, severity } = args;
    return withLspClient(file, 'diagnostics', async (client) => {
      let { diagnostics, unchecked } = await client!.diagnose(file);

      if (severity) {
        const severityMap: Record<string, number> = {
          'error': 1,
          'warning': 2,
          'info': 3,
          'hint': 4
        };
        const severityNum = severityMap[severity];
        diagnostics = diagnostics.filter(d => d.severity === severityNum);
      }

      if (diagnostics.length === 0) {
        if (unchecked) throw new Error(`not checked: ${unchecked}. Do not read this as clean.`);
        return severity
          ? `No ${severity} diagnostics in ${file}`
          : `No diagnostics in ${file}`;
      }

      const partial = unchecked ? `\n\nNot fully checked: ${unchecked}.` : '';
      return `Found ${diagnostics.length} diagnostic(s):\n\n${formatDiagnostics(diagnostics, file)}${partial}`;
    });
  }
};

export const lspTools = [lspDiagnosticsTool];
