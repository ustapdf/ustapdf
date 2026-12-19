#!/usr/bin/env node
// Writes this build's version, git commit and time into dist/build.js (see src/build.ts).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
let commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || commit; } catch { /* not a git checkout */ }
const build = { version, commit, time: new Date().toISOString() };
const file = path.join(root, 'dist', 'build.js');
const js = readFileSync(file, 'utf8');
const out = js.replace(/export const BUILD = \{[^}]*\};/, `export const BUILD = ${JSON.stringify(build)};`);
if (out === js) throw new Error('stamp-build: BUILD not found in dist/build.js');
writeFileSync(file, out);
console.log(`build ${version} ${commit} ${build.time}`);
