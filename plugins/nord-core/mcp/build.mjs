#!/usr/bin/env node
/**
 * Build script for standalone MCP server bundle
 * Bundles the MCP server into a standalone JS file for plugin distribution
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import { fileURLToPath } from 'url';

// Output to bridge/ directory (not gitignored) for plugin distribution
const outfile = '../bridge/mcp-server.cjs';

// Preamble: puts the global npm modules on NODE_PATH. The bundle itself needs none of them any more,
// but the shell tools pass NODE_PATH on, so a node command run in Bash finds what is installed globally.
const banner = `
// Resolve global npm modules for native package imports
try {
  var _cp = require('child_process');
  var _Module = require('module');
  var _globalRoot = _cp.execSync('npm root -g', { encoding: 'utf8', timeout: 5000 }).trim();
  if (_globalRoot) {
    var _sep = process.platform === 'win32' ? ';' : ':';
    process.env.NODE_PATH = _globalRoot + (process.env.NODE_PATH ? _sep + process.env.NODE_PATH : '');
    _Module._initPaths();
  }
} catch (_e) { /* npm not available - native modules will gracefully degrade */ }
`;

const buildConfig = {
  entryPoints: ['src/mcp/standalone-server.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  banner: { js: banner },
  // Prefer ESM entry points so UMD packages (e.g. jsonc-parser) get properly bundled
  mainFields: ['module', 'main'],
  // Externalize Node.js built-ins
  external: [
    'fs', 'path', 'os', 'util', 'stream', 'events',
    'buffer', 'crypto', 'http', 'https', 'url',
    'child_process', 'assert', 'module', 'net', 'tls',
    'dns', 'readline', 'tty', 'worker_threads',
  ],
};

// Second output: the LSP pieces the edit-diag hooks load (hooks/edit-diag-report.cjs).
// Vault: edit-diagnose-laeuft-ueber-den-warmen-mcp-server.
const hookBuildConfig = {
  ...buildConfig,
  entryPoints: ['src/tools/lsp/hook-entry.ts'],
  outfile: '../dist/tools/lsp/index.js',
  banner: undefined,
};

/** Both outputs; release.test.mjs builds them in memory and compares. */
export const configs = [buildConfig, hookBuildConfig];

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  await mkdir('../bridge', { recursive: true });
  if (process.argv.includes('--watch')) {
    const ctx = await esbuild.context(buildConfig);
    await ctx.watch();
    console.error(`Watching ${outfile}...`);
  } else {
    for (const config of configs) {
      await esbuild.build(config);
      console.error(`Built ${config.outfile}`);
    }
  }
}
