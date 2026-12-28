// Build the Claude Desktop extension (.mcpb) for one platform.
//   node packaging/mcpb/build.mjs [--platform win32|darwin|linux] [--arch x64|arm64]
// Run `npm run build` at the repository root first. The bundle carries the server and its
// production dependencies for that platform (the canvas renderer is a native module), so each
// platform gets its own .mcpb.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const platform = arg('--platform', process.platform);
const arch = arg('--arch', process.arch);
if (!['win32', 'darwin', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch)) throw new Error(`unsupported target ${platform}-${arch}`);

const here = import.meta.dirname;
const repo = path.resolve(here, '../..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: cmd === npm && process.platform === 'win32' });

const mcpPkg = JSON.parse(readFileSync(path.join(repo, 'packages/mcp/package.json'), 'utf8'));
const version = mcpPkg.version;
const out = path.join(here, 'out');
const work = path.join(out, `work-${platform}-${arch}`);
const stage = path.join(work, 'bundle');
rmSync(work, { recursive: true, force: true });
mkdirSync(path.join(stage, 'server'), { recursive: true });

// 1. Pack the two workspace packages exactly as they go to npm (prepack bundles the web editor).
run(npm, ['pack', '-w', '@ustapdf/core', '-w', '@ustapdf/mcp', '--pack-destination', work], repo);
const tgz = (name) => readdirSync(work).find((f) => f.startsWith(name) && f.endsWith('.tgz'));

// 2. Install them with production dependencies for the target platform.
writeFileSync(path.join(stage, 'server', 'package.json'), JSON.stringify({
  name: 'ustapdf-mcpb-server', private: true, type: 'module',
  dependencies: { '@ustapdf/core': `file:../../${tgz('ustapdf-core')}`, '@ustapdf/mcp': `file:../../${tgz('ustapdf-mcp')}` },
}, null, 2));
run(npm, ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--install-links', `--os=${platform}`, `--cpu=${arch}`, ...(platform === 'linux' ? ['--libc=glibc'] : [])], path.join(stage, 'server'));
// The server only needs node_modules; the lockfile and tarball references are build-time only.
rmSync(path.join(stage, 'server', 'package-lock.json'), { force: true });
writeFileSync(path.join(stage, 'server', 'package.json'), JSON.stringify({ name: 'ustapdf-mcpb-server', private: true, type: 'module' }, null, 2));
const entry = 'server/node_modules/@ustapdf/mcp/dist/launch.js';
if (!existsSync(path.join(stage, entry))) throw new Error('server entry point missing after install');

// Drop what the server never loads, to keep the download small.
const nm = path.join(stage, 'server', 'node_modules');
const drop = (rel) => rmSync(path.join(nm, rel), { recursive: true, force: true });
// pdf.js: the server uses only the legacy build plus fonts, cmaps, ICC profiles and wasm decoders.
['build', 'web', 'image_decoders', 'legacy/web', 'legacy/image_decoders'].forEach((d) => drop(`pdfjs-dist/${d}`));
// Noto Sans: only the four styles in packages/mcp/src/host.ts are used.
const keepFonts = new Set(['400Regular', '700Bold', '400Regular_Italic', '700Bold_Italic']);
for (const pkg of ['noto-sans', 'noto-serif', 'noto-sans-mono']) {
  const dir = path.join(nm, '@expo-google-fonts', pkg);
  if (existsSync(dir)) for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory() && !keepFonts.has(d.name)) drop(`@expo-google-fonts/${pkg}/${d.name}`);
}
// Tesseract: Node loads tesseract-core*.js with its .wasm; the *.wasm.js files are the browser builds.
for (const f of readdirSync(path.join(nm, 'tesseract.js-core'))) if (f.endsWith('.wasm.js')) drop(`tesseract.js-core/${f}`);
// TypeScript sources and source maps.
['@cantoo/pdf-lib/src', '@cantoo/fontkit/src'].forEach(drop);
(function strip(dir) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) strip(p);
    else if (d.name.endsWith('.map')) rmSync(p);
  }
})(nm);

// 3. List the tools by asking the server itself (only possible when building for this machine).
async function listTools() {
  if (platform !== process.platform || arch !== process.arch) return undefined;
  const child = spawn(process.execPath, [path.join(stage, entry), '--port', String(20000 + Math.floor(Math.random() * 20000))], { stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  const tools = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('tools/list timed out')), 30000);
    child.stdout.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n')) {
        try { const m = JSON.parse(line); if (m.id === 2) { clearTimeout(timer); resolve(m.result.tools); } } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcpb-build', version } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  }).finally(() => child.kill());
  const short = (s) => { const t = (s ?? '').split(/(?<=[a-z)]\.)\s+(?=[A-Z])/)[0].trim(); return t.length > 160 ? t.slice(0, 157) + '...' : t; };
  return tools.map((t) => ({ name: t.name, description: short(t.description) }));
}
const toolList = await listTools();
const cached = path.join(here, 'tools.json');
if (toolList) writeFileSync(cached, JSON.stringify(toolList, null, 2) + '\n');
const tools = toolList ?? (existsSync(cached) ? JSON.parse(readFileSync(cached, 'utf8')) : undefined);

// 4. Manifest, icon, licence.
const manifest = JSON.parse(readFileSync(path.join(here, 'manifest.template.json'), 'utf8'));
manifest.version = version;
manifest.server.entry_point = entry;
manifest.server.mcp_config.args[0] = `\${__dirname}/${entry}`;
manifest.compatibility.platforms = [platform];
if (tools) manifest.tools = tools;
writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
cpSync(path.join(here, 'icon.png'), path.join(stage, 'icon.png'));
cpSync(path.join(repo, 'LICENSE'), path.join(stage, 'LICENSE'));
cpSync(path.join(here, 'README.md'), path.join(stage, 'README.md'));

// 5. Validate and pack.
const mcpb = path.join(repo, 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js');
const file = path.join(out, `ustapdf-${version}-${platform}-${arch}.mcpb`);
run(process.execPath, [mcpb, 'validate', path.join(stage, 'manifest.json')], repo);
run(process.execPath, [mcpb, 'pack', stage, file], repo);
rmSync(work, { recursive: true, force: true });
console.log(`\n${file}`);
