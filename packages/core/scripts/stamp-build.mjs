#!/usr/bin/env node
// Writes this build's identity into dist/build.js (see src/build.ts): the package version and the
// newest commit that changed the code the editor and the MCP server share (packages/core, packages/mcp).
// Editor-only changes do not count, so an editor built from another branch still matches a server
// built from main when their shared code is the same.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const repo = path.resolve(root, '../..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
let commit = 'unknown';
let time = '';
try {
  const out = execFileSync('git', ['-C', repo, 'log', '-1', '--no-merges', '--format=%h %aI', '--', 'packages/core', 'packages/mcp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (out) { const [h, t] = out.split(' '); commit = h; time = new Date(t).toISOString(); }
} catch { /* not a git checkout (e.g. a Docker build): only the version is known */ }
const build = { version, commit, time };
const file = path.join(root, 'dist', 'build.js');
const js = readFileSync(file, 'utf8');
const res = js.replace(/export const BUILD = \{[^}]*\};/, `export const BUILD = ${JSON.stringify(build)};`);
if (res === js) throw new Error('stamp-build: BUILD not found in dist/build.js');
writeFileSync(file, res);
console.log(`build ${version} ${commit} ${time}`);
