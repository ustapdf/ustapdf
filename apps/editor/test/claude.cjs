// "Install in Claude Desktop" gives the extension to Claude itself; Windows is not left to ask which program to use.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { claudeProgram, handOver } = require('../electron/claude.cjs');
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
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? 'CLAUDE TEST FAILED' : 'CLAUDE TEST PASSED');
  process.exit(failed ? 1 : 0);
})();
