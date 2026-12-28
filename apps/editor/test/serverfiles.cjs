// The server laid out for the Claude extension: the real electron/serverfiles.cjs with small extension files.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { zipSync, strToU8 } = require('fflate');
const s = require('../electron/serverfiles.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} claude server: ${what}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-server-'));
const pkg = 'server/node_modules/@ustapdf/mcp/';
let n = 0;
const make = (version, more = {}) => { const f = path.join(tmp, `${n++}.mcpb`); fs.writeFileSync(f, zipSync({ 'manifest.json': strToU8('{}'), [`${pkg}package.json`]: strToU8(JSON.stringify({ version })), [`${pkg}dist/cli.js`]: strToU8('x'.repeat(5000)), 'server/empty.txt': new Uint8Array(0), ...more })); return f; };
const refused = async (p) => { try { await p; return false; } catch { return true; } };
(async () => {
  const dir = path.join(tmp, 'server'), current = () => JSON.parse(fs.readFileSync(path.join(dir, 'current.json'), 'utf8')).version, has = (v) => fs.existsSync(path.join(dir, v, 'node_modules/@ustapdf/mcp/dist/cli.js'));
  check(await s.layOut(make('1.0.0'), '1.0.0', dir) && current() === '1.0.0' && has('1.0.0') && !fs.existsSync(path.join(dir, '1.0.0', 'manifest.json')), 'the server is unpacked and named');
  check(await s.layOut('missing file', '1.0.0', dir), 'done once: the file is not read again');
  await s.layOut(make('1.0.1'), '1.0.1', dir); await s.layOut(make('1.0.2'), '1.0.2', dir);
  check(current() === '1.0.2' && has('1.0.2') && has('1.0.1') && !has('1.0.0'), 'an update keeps the one before, which may still run');
  check(await refused(s.layOut(make('9.9.9'), '1.0.3', dir)) && await refused(s.layOut(make('1.0.3', { 'server/../../out.txt': strToU8('x') }), '1.0.3', dir)) && await refused(s.layOut(make('1.0.3', { 'server/C:\\out.txt': strToU8('x') }), '1.0.3', dir)), 'another version, or a file outside the folder, is refused');
  const cut = make('1.0.3'); fs.truncateSync(cut, 200);
  check(await refused(s.layOut(cut, '1.0.3', dir)) && !(await s.layOut(make('1.0.3'), '../x', dir)), 'so is a damaged file');
  check(current() === '1.0.2' && !fs.existsSync(path.join(tmp, 'out.txt')) && !fs.readdirSync(dir).some((d) => d.startsWith('new-')), 'after a refusal everything is as before');
  const claude = path.join(tmp, 'Claude'); const before = await s.extensionInstalled(claude);
  fs.mkdirSync(path.join(claude, 'Claude Extensions', 'local.mcpb.ustapdf-contributors.ustapdf'), { recursive: true });
  check(!before && await s.extensionInstalled(claude), 'only where the extension is installed');
  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
