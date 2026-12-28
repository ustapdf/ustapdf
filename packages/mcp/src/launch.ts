#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { newerServer } from './start.js';

const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const newer = newerServer(own);
try {
  if (newer) await import(pathToFileURL(newer).href);
} catch (e: any) {
  process.stderr.write(`[ustapdf] the newer server could not be started, using ${own}: ${e?.message ?? e}\n`);
  await import('./cli.js');
}
if (!newer) await import('./cli.js');
