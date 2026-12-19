// Put the Claude Desktop extension (.mcpb) for the target platform into apps/editor/vendor/mcpb/,
// so the desktop app can install it into Claude Desktop without a download (#36).
//   node scripts/vendor-mcpb.mjs [--platform win32|darwin|linux] [--arch x64|arm64]
// USTAPDF_NO_MCPB=1 skips it (the app then downloads the extension from the release when asked).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

if (/^(1|true)$/i.test(process.env.USTAPDF_NO_MCPB ?? '')) { console.log('vendor-mcpb: skipped'); process.exit(0); }
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const platform = arg('--platform', process.platform);
const arch = arg('--arch', process.arch);
const repo = path.resolve(import.meta.dirname, '../../..');
const out = path.join(repo, 'packaging/mcpb/out');
execFileSync(process.execPath, [path.join(repo, 'packaging/mcpb/build.mjs'), '--platform', platform, '--arch', arch], { cwd: repo, stdio: 'inherit' });
const file = readdirSync(out).filter((f) => f.endsWith(`-${platform}-${arch}.mcpb`)).sort().pop();
if (!file) throw new Error('the .mcpb was not built');
const dest = path.resolve(import.meta.dirname, '../vendor/mcpb');
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
cpSync(path.join(out, file), path.join(dest, file));
console.log(`vendor-mcpb: ${path.join(dest, file)}`);
