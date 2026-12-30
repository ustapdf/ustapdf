// "Install in Claude Desktop" gives the extension to Claude itself; Windows is not left to ask which program to use.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { claudeProgram, handOver, configured } = require('../electron/claude.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} claude: ${what}`); if (!ok) failed++; };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-claudetest-'));
  const put = (...p) => { const f = path.join(dir, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
  check(claudeProgram(dir) === undefined, 'no Claude, no program');
  put('Microsoft', 'WindowsApps', 'Claude_other', 'claude-desktop.exe');
  check(claudeProgram(dir) === undefined, 'a package of another publisher is not taken for Claude');
  const old = put('AnthropicClaude', 'claude.exe');
  check(claudeProgram(dir) === old, 'the older installer is found');
  const msix = put('Microsoft', 'WindowsApps', 'Claude_pzs8sxrjxfjjc', 'claude-desktop.exe');
  check(claudeProgram(dir) === msix, 'the packaged Claude comes first');

  const run = async (o, openError = '') => {
    const log = [];
    const shell = { openPath: async (f) => { log.push(`open ${f}`); return openError; }, showItemInFolder: (f) => log.push(`show ${f}`) };
    const how = await handOver('x.mcpb', shell, { platform: 'win32', claudeProgram: () => undefined, associated: async () => false, start: async (p, a) => { log.push(`start ${p} ${a}`); }, ...o });
    return `${how}: ${log.join(', ')}`;
  };
  const fails = async () => { throw new Error('not allowed'); };
  check(await run({ claudeProgram: () => 'C' }) === 'opened: start C x.mcpb', 'Claude gets the file, Windows is not asked');
  check(await run({}) === 'manual: show x.mcpb', 'nothing opens such files: its folder is shown, no list of wrong programs');
  check(await run({ associated: async () => true }) === 'opened: open x.mcpb', 'a program that registered the files opens it');
  check(await run({ claudeProgram: () => 'C', start: fails }) === 'manual: show x.mcpb', 'Claude cannot be started: by hand');
  check(await run({ platform: 'darwin' }) === 'opened: open x.mcpb' && await run({ platform: 'linux' }, 'no program') === 'manual: open x.mcpb, show x.mcpb', 'other systems open it as before');

  const cfg = async (text) => { fs.writeFileSync(path.join(dir, 'claude_desktop_config.json'), typeof text === 'string' ? text : JSON.stringify({ mcpServers: text })); return configured(dir); };
  check(await configured(path.join(dir, 'none')) === undefined && await cfg('{ not json') === undefined && await cfg('null') === undefined && await cfg('{}') === undefined, 'no settings file, or one that cannot be read: not set up');
  check(await cfg({ files: { command: 'npx', args: ['-y', 'other@latest'] }, x: null }) === undefined, 'other servers are not taken for UstaPDF');
  check(await cfg({ ustapdf: { command: 'cmd', args: ['/c', 'npx', '-y', '@ustapdf/mcp@latest', '--stdio'] } }) === 'latest', 'set up with the newest server');
  check(await cfg('\uFEFF' + JSON.stringify({ mcpServers: { pdf: { command: 'npx', args: ['@ustapdf/mcp@latest'] } } })) === 'latest', 'under another name, in a file with a byte order mark');
  check(await cfg({ ustapdf: { command: 'npx', args: ['-y', '@ustapdf/mcp@0.6.2'] } }) === 'other' && await cfg({ UstaPDF: { command: 'node', args: ['cli.js'] } }) === 'other', 'a fixed version, or a program of the user\'s own');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? 'CLAUDE TEST FAILED' : 'CLAUDE TEST PASSED');
  process.exit(failed ? 1 : 0);
})();
