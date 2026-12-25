/**
 * LSP Server Configurations
 *
 * Defines known language servers and their configurations.
 * Supports auto-detection and installation hints.
 */

import { spawnSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'fs';
import { delimiter, dirname, extname, isAbsolute, join } from 'path';

export interface LspServerConfig {
  name: string;
  command: string;
  args: string[];
  extensions: string[];
  installHint: string;
  initializationOptions?: Record<string, unknown>;
  initializeTimeoutMs?: number;
  /** Settings sent once after the start (workspace/didChangeConfiguration). */
  settings?: (workspaceRoot: string) => unknown;
  /** Default environment for this server; the environment of the MCP server wins (see LspClient.connect). */
  env?: Record<string, string>;
}

const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];

const TYPESCRIPT_CLASSIC_SERVER: LspServerConfig = {
  name: 'TypeScript Language Server',
  command: 'typescript-language-server',
  args: ['--stdio'],
  extensions: TYPESCRIPT_EXTENSIONS,
  installHint: 'npm install -g typescript-language-server typescript'
};

function readTypeScriptMajorVersion(packageRoot: string): number | null {
  try {
    const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof packageJson.version !== 'string') {
      return null;
    }

    const major = Number.parseInt(packageJson.version.split('.')[0] ?? '', 10);
    return Number.isNaN(major) ? null : major;
  } catch {
    return null;
  }
}

function shouldUseNativeTypeScriptServer(packageRoot: string): boolean {
  const majorVersion = readTypeScriptMajorVersion(packageRoot);
  if (majorVersion !== null && majorVersion >= 7) {
    return true;
  }

  if (existsSync(join(packageRoot, 'lib', 'getExePath.js'))) {
    return true;
  }

  return !existsSync(join(packageRoot, 'lib', 'tsserver.js'));
}

/**
 * PATH for finding and running a language server, without the folders of the project: `npm run` puts its
 * node_modules/.bin there, and a relative entry points into it, because the server starts in the project.
 */
export function machinePath(): string {
  return (process.env.PATH ?? '').split(delimiter).filter((dir) => isAbsolute(dir) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)).join(delimiter);
}

/**
 * The TypeScript the machine offers: the first `tsc` on PATH, never one out of
 * a project. A language server starts by itself on every edit, so a repository
 * that brings its own node_modules/.bin/tsc would run its code unasked.
 */
function findGlobalTypeScript(): { bin: string; packageRoot: string } | null {
  const executable = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  for (const dir of machinePath().split(delimiter)) {
    const bin = join(dir, executable);
    if (!existsSync(bin)) continue;
    // The first one that belongs to a TypeScript package; the shim of a version manager (volta, mise) does not.
    try {
      const packageRoot = dirname(dirname(realpathSync(bin)));   // <pkg>/bin/tsc
      if (existsSync(join(packageRoot, 'package.json'))) return { bin, packageRoot };
    } catch { /* gone meanwhile */ }
  }
  return null;
}

/**
 * Native beats classic -- even for a project pinned to TypeScript 5/6. Julius,
 * 2026-09-24: the classic server waits 4-8 s per clean edit for a publish that
 * never comes; TS 6 is the bridge to 7 and the differences are small. Classic
 * stays for a machine whose own TypeScript is older than 7; it gets that
 * TypeScript by path, because it would take the project's otherwise.
 * ponytail: every project sees the verdict of the machine's TypeScript; add a
 * per-project opt-in to its own version if one needs it.
 */
function getTypeScriptServer(): LspServerConfig {
  const global = findGlobalTypeScript();
  if (global && !shouldUseNativeTypeScriptServer(global.packageRoot)) {
    return {
      ...TYPESCRIPT_CLASSIC_SERVER,
      initializationOptions: { tsserver: { path: join(global.packageRoot, 'lib', 'tsserver.js') } }
    };
  }
  return {
    name: 'TypeScript 7 Native Language Server (typescript-go)',
    // Without one this names what is missing; no command is called that.
    command: global?.bin ?? 'tsc outside the project',
    args: ['--lsp', '--stdio'],
    extensions: TYPESCRIPT_EXTENSIONS,
    installHint: 'npm install -g typescript'
  };
}

/**
 * Where the project's own Python packages are. Without this pyright knows those of the machine's python3 only and
 * calls every import of the project missing. As folders to read, not as `python.pythonPath`: pyright runs that one.
 * ponytail: the nearest .venv or venv from the project up to the root of its git repository (the members of a uv
 * workspace share the one there); for another place the project has its pyrightconfig.json.
 */
function sitePackages(workspaceRoot: string): string[] {
  const dirs = [workspaceRoot];
  while (!existsSync(join(dirs[0], '.git')) && dirname(dirs[0]) !== dirs[0]) dirs.unshift(dirname(dirs[0]));
  const candidates = existsSync(join(dirs[0], '.git')) ? dirs.reverse() : [workspaceRoot];
  for (const lib of candidates.flatMap((dir) => [join(dir, '.venv', 'lib'), join(dir, 'venv', 'lib')])) {
    if (existsSync(lib)) return readdirSync(lib).map((python) => join(lib, python, 'site-packages')).filter((d) => existsSync(d));
  }
  return [];
}

/**
 * Known LSP servers and their configurations
 */
export const LSP_SERVERS: Record<string, LspServerConfig> = {
  typescript: TYPESCRIPT_CLASSIC_SERVER,
  python: {
    name: 'Python Language Server (pyright)',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: ['.py', '.pyw'],
    installHint: 'npm install -g pyright, or your package manager',
    settings: (workspaceRoot) => ({ python: { analysis: { extraPaths: sitePackages(workspaceRoot) } } })
  },
  rust: {
    name: 'Rust Analyzer',
    command: 'rust-analyzer',
    args: [],
    extensions: ['.rs'],
    installHint: 'rustup component add rust-analyzer'
  },
  go: {
    name: 'gopls',
    command: 'gopls',
    args: ['serve'],
    extensions: ['.go'],
    installHint: 'go install golang.org/x/tools/gopls@latest',
    // ponytail: one soft limit for every Go module (measured 2026-12-14 on orch_tui: peak 1.1 GB -> 0.68 GB at 512 MiB);
    // a module above that runs the garbage collector more often. Tune per module if a request times out
    // (NORD_LSP_TIMEOUT_MS) — or set GOMEMLIMIT in the MCP server's environment, which wins.
    env: { GOMEMLIMIT: '512MiB' }
  },
  c: {
    name: 'clangd',
    command: 'clangd',
    args: [],
    extensions: ['.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hxx'],
    installHint: 'Install clangd from your package manager or LLVM'
  },
  java: {
    name: 'Eclipse JDT Language Server',
    command: 'jdtls',
    args: [],
    extensions: ['.java'],
    installHint: 'Install from https://github.com/eclipse/eclipse.jdt.ls'
  },
  json: {
    name: 'JSON Language Server',
    command: 'vscode-json-language-server',
    args: ['--stdio'],
    extensions: ['.json', '.jsonc'],
    installHint: 'npm install -g vscode-langservers-extracted'
  },
  html: {
    name: 'HTML Language Server',
    command: 'vscode-html-language-server',
    args: ['--stdio'],
    extensions: ['.html', '.htm'],
    installHint: 'npm install -g vscode-langservers-extracted'
  },
  css: {
    name: 'CSS Language Server',
    command: 'vscode-css-language-server',
    args: ['--stdio'],
    extensions: ['.css', '.scss', '.less'],
    installHint: 'npm install -g vscode-langservers-extracted'
  },
  vue: {
    name: 'Vue Language Server (Volar)',
    command: 'vue-language-server',
    args: ['--stdio'],
    extensions: ['.vue'],
    installHint: 'npm install -g @vue/language-server'
  },
  toml: {
    name: 'Taplo (TOML)',
    command: 'taplo',
    args: ['lsp', 'stdio'],
    extensions: ['.toml'],
    installHint: 'cargo install taplo-cli --locked, or your package manager'
  },
  yaml: {
    name: 'YAML Language Server',
    command: 'yaml-language-server',
    args: ['--stdio'],
    extensions: ['.yaml', '.yml'],
    installHint: 'npm install -g yaml-language-server'
  },
  php: {
    name: 'PHP Language Server (Intelephense)',
    command: 'intelephense',
    args: ['--stdio'],
    extensions: ['.php', '.phtml'],
    installHint: 'npm install -g intelephense'
  },
  ruby: {
    name: 'Ruby Language Server (Solargraph)',
    command: 'solargraph',
    args: ['stdio'],
    extensions: ['.rb', '.rake', '.gemspec', '.erb'],
    installHint: 'gem install solargraph'
  },
  lua: {
    name: 'Lua Language Server',
    command: 'lua-language-server',
    args: [],
    extensions: ['.lua'],
    installHint: 'Install from https://github.com/LuaLS/lua-language-server'
  },
  kotlin: {
    name: 'Kotlin Language Server',
    command: 'kotlin-lsp',
    args: ['--stdio'],
    extensions: ['.kt', '.kts'],
    installHint: 'Install from https://github.com/Kotlin/kotlin-lsp (brew install JetBrains/utils/kotlin-lsp)',
    initializeTimeoutMs: 5 * 60 * 1000
  },
  elixir: {
    name: 'ElixirLS',
    command: 'elixir-ls',
    args: [],
    extensions: ['.ex', '.exs', '.heex', '.eex'],
    installHint: 'Install from https://github.com/elixir-lsp/elixir-ls'
  },
  csharp: {
    name: 'OmniSharp',
    command: 'omnisharp',
    args: ['-lsp'],
    extensions: ['.cs'],
    installHint: 'dotnet tool install -g omnisharp'
  },
  dart: {
    name: 'Dart Analysis Server',
    command: 'dart',
    args: ['language-server', '--protocol=lsp'],
    extensions: ['.dart'],
    installHint: 'Install Dart SDK from https://dart.dev/get-dart or Flutter SDK from https://flutter.dev'
  },
  swift: {
    name: 'SourceKit-LSP',
    command: 'sourcekit-lsp',
    args: [],
    extensions: ['.swift'],
    installHint: 'Install Swift from https://swift.org/download or via Xcode'
  },
  verilog: {
    name: 'Verible Verilog Language Server',
    command: 'verible-verilog-ls',
    args: ['--rules_config_search'],
    extensions: ['.v', '.vh', '.sv', '.svh'],
    installHint: 'Download from https://github.com/chipsalliance/verible/releases'
  }
};

/**
 * Check if a command exists in PATH
 */
export function commandExists(command: string): boolean {
  if (isAbsolute(command)) return existsSync(command);
  const checkCommand = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(checkCommand, [command], { stdio: 'ignore', env: { ...process.env, PATH: machinePath() } });
  return result.status === 0;
}

/**
 * Get the LSP server config for a file based on its extension.
 */
export function getServerForFile(filePath: string): LspServerConfig | null {
  const ext = extname(filePath).toLowerCase();

  if (TYPESCRIPT_EXTENSIONS.includes(ext)) {
    return getTypeScriptServer();
  }

  for (const [_, config] of Object.entries(LSP_SERVERS)) {
    if (config.extensions.includes(ext)) {
      return config;
    }
  }

  return null;
}
