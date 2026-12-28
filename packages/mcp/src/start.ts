/*
 * How the Claude Desktop extension starts the server. The extension stays as it was installed, while the UstaPDF
 * app updates itself; so the app leaves the server that came with it in ~/.ustapdf/server/<version>, and the newer
 * of the two is run. Nothing is downloaded here.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const parts = (v: unknown) => { const m = typeof v === 'string' && /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(v); return m ? [+m[1], +m[2], +m[3]] : undefined; };

/** a > b, for plain x.y.z versions; anything else is never newer */
export function isNewer(a: unknown, b: unknown): boolean {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The server the app left, if it is whole and newer than `own`. */
export function newerServer(own: string, dir = path.join(process.env.USTAPDF_CACHE ?? path.join(os.homedir(), '.ustapdf'), 'server')): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(path.join(dir, 'current.json'), 'utf8'));
    if (!isNewer(version, own)) return undefined;
    const pkg = path.join(dir, version, 'node_modules', '@ustapdf', 'mcp');
    if (JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version !== version) return undefined;
    const cli = path.join(pkg, 'dist', 'cli.js');
    readFileSync(cli);
    return cli;
  } catch { return undefined; }
}
