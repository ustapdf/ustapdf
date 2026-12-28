// The Claude extension does not update itself, this app does. So the server that came with the app is laid out in
// ~/.ustapdf/server/<version>, where the extension looks for one newer than its own (packages/mcp/src/start.ts).
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const inflate = promisify(zlib.inflateRaw);

const MAX_FILES = 60000, MAX_BYTES = 1.5e9, UNDER = 'server/';
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const serverDir = () => path.join(process.env.USTAPDF_CACHE || path.join(os.homedir(), '.ustapdf'), 'server');

/** Unpack the server/ part of an extension file into `dest` (a new folder). */
async function unpack(file, dest) {
  const b = await fs.readFile(file);
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not an extension file');
  const count = b.readUInt16LE(e + 10);
  let at = b.readUInt32LE(e + 16), total = 0;
  if (count > MAX_FILES) throw new Error('too many files');
  const root = path.resolve(dest) + path.sep, made = new Set();
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged extension file');
    const method = b.readUInt16LE(at + 10), packed = b.readUInt32LE(at + 20), size = b.readUInt32LE(at + 24);
    const n = b.readUInt16LE(at + 28), local = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + n);
    at += 46 + n + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
    if (!name.startsWith(UNDER) || name.endsWith('/')) continue;
    const to = path.resolve(dest, name.slice(UNDER.length));
    if (!to.startsWith(root) || /[\\:\0]/.test(name)) throw new Error(`a file outside the folder: ${name}`);
    if ((total += size) > MAX_BYTES) throw new Error('too large');
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + packed);
    const data = method === 0 ? raw : method === 8 ? await inflate(raw, { maxOutputLength: Math.max(size, 1) }) : null;
    if (!data || data.length !== size) throw new Error(`damaged: ${name}`);
    const dir = path.dirname(to);
    if (!made.has(dir)) { await fs.mkdir(dir, { recursive: true }); made.add(dir); }
    await fs.writeFile(to, data);
  }
}

/** Lay out the server of `version` from the extension file, once; older ones are removed when nothing runs them. */
async function layOut(file, version, dir = serverDir()) {
  if (!VERSION.test(version)) return false;
  const current = path.join(dir, 'current.json');
  const known = await fs.readFile(current, 'utf8').then((t) => JSON.parse(t).version).catch(() => undefined);
  const dest = path.join(dir, version);
  if (known === version && await fs.stat(path.join(dest, 'node_modules', '@ustapdf', 'mcp', 'package.json')).catch(() => null)) return true;
  await fs.mkdir(dir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(dir, 'new-'));
  try {
    await unpack(file, tmp);
    const pkg = JSON.parse(await fs.readFile(path.join(tmp, 'node_modules', '@ustapdf', 'mcp', 'package.json'), 'utf8'));
    if (pkg.version !== version) throw new Error(`the extension holds ${pkg.version}, not ${version}`);
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rename(tmp, dest);
  } catch (e) { await fs.rm(tmp, { recursive: true, force: true }).catch(() => {}); throw e; }
  await fs.writeFile(`${current}.tmp`, JSON.stringify({ version }));
  await fs.rename(`${current}.tmp`, current);
  // a running server keeps loading from its folder: the one before this stays until the next update
  for (const d of await fs.readdir(dir)) if (VERSION.test(d) && d !== version && d !== known) await fs.rm(path.join(dir, d), { recursive: true, force: true }).catch(() => {});
  return true;
}

/** Is the UstaPDF extension installed in Claude Desktop? */
async function extensionInstalled(claudeDir) {
  const names = await fs.readdir(path.join(claudeDir, 'Claude Extensions')).catch(() => []);
  return names.some((n) => /ustapdf/i.test(n));
}

module.exports = { layOut, unpack, extensionInstalled, serverDir };
