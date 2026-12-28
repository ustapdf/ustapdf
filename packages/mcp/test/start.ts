/* Which server the Claude extension starts: its own, or a newer one the UstaPDF app left. */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isNewer, newerServer } from '../src/start.js';
let failed = 0;
const check = (ok: boolean, m: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} start: ${m}`); if (!ok) failed++; };
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-start-')), dir = path.join(cache, 'server');
const leave = (current: unknown, version = current, code = 'process.stdout.write("newer " + process.argv.slice(2).join())') => {
  const p = path.join(dir, String(current).replace(/[^\d.]/g, '_'), 'node_modules/@ustapdf/mcp');
  fs.mkdirSync(path.join(p, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ version, type: 'module' }));
  fs.writeFileSync(path.join(p, 'dist/cli.js'), code);
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version: current }));
};
check(isNewer('0.6.11', '0.6.9') && isNewer('1.0.0', '0.99.99') && !isNewer('0.6.9', '0.6.9') && !isNewer('0.6.9', '0.6.11') && !isNewer('../1.0.0', '0.0.1') && !isNewer('9.9.9-x', '0.0.1') && !isNewer(undefined, '0.0.1'), 'versions are compared as numbers');
check(newerServer('0.0.1', dir) === undefined, 'nothing left: its own');
leave('99.0.0');
check(!!newerServer('0.6.11', dir) && !newerServer('99.0.0', dir), 'a newer one is taken, the same one is not');
const launch = path.resolve(import.meta.dirname, '../dist/launch.js');
const run = () => execFileSync(process.execPath, [launch, '--help'], { env: { ...process.env, USTAPDF_CACHE: cache }, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
check(run() === 'newer --help', 'it is started with the same settings');
leave('99.0.0', '99.0.0', 'import "./not-there.js";');
check(/^UstaPDF MCP server/.test(run()), 'one that does not start is passed over');
leave('99.0.0', '98.0.0'); const wrong = newerServer('0.6.11', dir);
fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version: '../../99.0.0' }));
check(!wrong && !newerServer('0.6.11', dir) && /^UstaPDF MCP server/.test(run()), 'a name that is no version, or another version inside, is not followed');
fs.rmSync(cache, { recursive: true, force: true });
if (failed) process.exit(1);
