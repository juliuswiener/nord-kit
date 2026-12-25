#!/usr/bin/env node
// What ships is what the source says: the built files match src/, src/ has no type error, and
// plugin.json and marketplace.json name the same version (an unchanged one ships nothing).
// Run: node release.test.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { configs } from './build.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
let cases = 0, red = 0;
const check = (name, ok, got) => { cases++; if (!ok) { red++; console.log(`FAIL ${name}: ${got}`); } };

for (const config of configs) {
  const [built] = (await esbuild.build({ ...config, absWorkingDir: HERE, write: false })).outputFiles;
  check(`${relative(ROOT, built.path)} is built from the current src/`,
    existsSync(built.path) && readFileSync(built.path).equals(Buffer.from(built.contents)), 'it differs; run `npm run build` in mcp/ and commit the result');
}

const tsc = spawnSync(process.execPath, [join(HERE, 'node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: HERE, encoding: 'utf8' });
check('src/ has no type error', tsc.status === 0, `${tsc.stdout}${tsc.stderr}`.split('\n').slice(0, 3).join(' | '));

const json = (file) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
const local = json('.claude-plugin/marketplace.json').plugins.filter((p) => typeof p.source === 'string');
check('the marketplace has local plugins', local.length > 0, 'none found');
for (const p of local) {
  const { version } = json(join(p.source, '.claude-plugin/plugin.json'));
  check(`${p.name}: one version`, !!version && version === p.version, `plugin.json ${version}, marketplace.json ${p.version}`);
}

console.log(`${cases} cases, ${red} red`);
process.exit(red ? 1 : 0);
