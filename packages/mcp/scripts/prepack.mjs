// Bundle the built web editor into the npm package so `npx @ustapdf/mcp` can serve it.
import { cpSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
const here = path.resolve(import.meta.dirname, '..');
const src = path.resolve(here, '../../apps/editor/dist');
const dst = path.join(here, 'editor');
if (!existsSync(path.join(src, 'index.html'))) {
  console.error('apps/editor/dist is missing: run `npm run build` at the repository root first.');
  process.exit(1);
}
if (!existsSync(path.join(here, 'dist', 'cli.js'))) {
  console.error('packages/mcp/dist is missing: run `npm run build` at the repository root first.');
  process.exit(1);
}
rmSync(dst, { recursive: true, force: true });
cpSync(src, dst, { recursive: true });
console.log('bundled web editor into', dst);
