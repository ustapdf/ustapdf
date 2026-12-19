/* Quick run of the roadmap tests only: npx tsx test/roadmap-only.ts */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { callTool, ToolContext } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';
import { roadmapTests } from './roadmap.js';

const out = path.join(os.tmpdir(), 'ustapdf-test', `roadmap-${Date.now()}`);
let failures = 0;
let ctx: ToolContext;
async function call(name: string, args: Record<string, unknown> = {}, expectError = false) {
  const t0 = Date.now();
  const r = await callTool(name, args, ctx);
  const ok = expectError ? r.isError : !r.isError;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${Date.now() - t0} ms) ${r.text.split('\n')[0].slice(0, 110)}`);
  if (!ok) console.log('      ' + r.text.replace(/\n/g, '\n      '));
  return r;
}
function check(cond: boolean, msg: string) { console.log(`${cond ? 'PASS' : 'FAIL'} check: ${msg}`); if (!cond) failures++; }
await fs.mkdir(out, { recursive: true });
ctx = await createNodeContext({ root: out, origin: 'test' });
await roadmapTests(call, check, ctx, out);
await terminateOcr?.();
console.log(failures ? `${failures} FAILURE(S) — ${out}` : `ROADMAP PASSED — ${out}`);
process.exit(failures ? 1 : 0);
