// Desktop watched folders end to end: the real electron/main.cjs with a fake electron module, the real core for the workflow.
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const ROOT = path.resolve(__dirname, '../../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-watch-'));
const inDir = path.join(tmp, 'gelen'); fs.mkdirSync(inDir);
const handlers = new Map(); const sent = [];
let onSend = () => {};
const fake = {
  app: { getPath: (k) => path.join(tmp, k), whenReady: () => Promise.resolve(), requestSingleInstanceLock: () => true, on() {}, quit() {}, getLocale: () => 'en', getVersion: () => '0.0.0' },
  session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
  ipcMain: { handle: (n, fn) => handlers.set(n, fn), on() {} },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [inDir] }), showSaveDialog: async () => ({ canceled: true }), showErrorBox() {} },
  shell: { openPath: async () => '', openExternal() {} },
  Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
  BrowserWindow: class { on() {} constructor() { fake.window = this; this.webContents = { mainFrame: {}, executeJavaScript: async () => [null, null], send: (ch, m) => { sent.push(ch); onSend(ch, m); }, on() {}, setWindowOpenHandler() {}, isLoading: () => false }; } loadFile() {} isDestroyed() { return false; } static getAllWindows() { return [1]; } },
};
const orig = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fake : orig.call(this, req, ...rest); };
require(path.join(ROOT, 'apps/editor/electron/main.cjs'));
// a call as the editor's own page makes it: from the window's main frame
const call = (n, ...a) => handlers.get(n)({ sender: fake.window.webContents, senderFrame: fake.window.webContents.mainFrame }, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const core = await import(pathToFileURL(path.join(ROOT, 'packages/core/dist/index.js')));
  const host = await import(pathToFileURL(path.join(ROOT, 'packages/mcp/dist/host.js')));
  const ctx = await host.createNodeContext({ root: tmp, workflows: core.memoryWorkflowStore() });
  await core.callTool('save_workflow', { name: 'Damga', params: [{ name: 'e', default: 'GELDI' }], steps: [{ tool: 'add_watermark', args: { text: '{{e}}' } }] }, ctx);
  await core.callTool('text_to_pdf', { text: 'merhaba' }, ctx);
  const pdf = ctx.ws.get().bytes;
  // the page side: same code as initWatchedFolders
  onSend = async (ch, job) => {
    if (ch !== 'ustapdf:watch-job') return;
    const w = await ctx.workflows.get(job.workflow);
    const res = w ? await core.runBatch(ctx, [{ name: job.name, bytes: job.data }], { steps: core.substitute(w.steps, core.resolveParams(w, job.params)), naming: job.naming }) : [{ ok: false, error: 'no workflow' }];
    await call('ustapdf:watch-job-done', job.jobId, res[0].ok ? { ok: true, name: res[0].name, data: res[0].bytes } : { ok: false, error: res[0].error });
  };
  const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) process.exitCode = 1; };
  // what the page may not do through this side
  const no = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  check(/not allowed/.test(await no(Promise.resolve().then(() => handlers.get('ustapdf:watch-list')({ sender: {}, senderFrame: {} })))) && /not allowed/.test(await no(Promise.resolve().then(() => handlers.get('ustapdf:read-file')({ sender: fake.window.webContents, senderFrame: {} }, 'x')))), 'only the editor page, in its own frame, is answered');
  const secret = path.join(tmp, 'gizli.txt'); fs.writeFileSync(secret, 'gizli');
  check(/not opened or saved here before/.test(await no(call('ustapdf:read-file', secret))), 'a file the user did not choose is not read for the page');
  const plant = path.join(tmp, 'Startup', 'x.bat');
  check(await call('ustapdf:save-file', { path: plant, data: new Uint8Array([1, 2]) }) === null && !fs.existsSync(plant), 'saving to a place the user did not choose asks first (and writes nothing when the answer is no)');
  let err; try { await call('ustapdf:watch-add', { folder: inDir, workflow: 'Damga' }); } catch (e) { err = e.message; }
  check(/folder picker/.test(err ?? ''), 'unpicked folder is refused');
  const picked = await call('ustapdf:pick-folder');
  fs.writeFileSync(path.join(inDir, 'once.pdf'), pdf); // already there before watching starts
  let list = await call('ustapdf:watch-add', { folder: picked, workflow: 'Damga', naming: '{name}-damgali.pdf' });
  check(list.length === 1 && list[0].output.endsWith('ustapdf-out'), 'watch added with default output folder');
  err = undefined; try { await call('ustapdf:watch-add', { folder: picked, workflow: 'Damga' }); } catch (e) { err = e.message; }
  check(/already watched/.test(err ?? ''), 'same folder twice is refused');
  list = await call('ustapdf:watch-ready');
  check(list[0].running, 'watcher running after the page is ready');
  // a file copied slowly: must not be read half-way
  const fd = fs.openSync(path.join(inDir, 'yavas.pdf'), 'w'); fs.writeSync(fd, pdf.subarray(0, 100));
  fs.writeFileSync(path.join(inDir, 'bozuk.pdf'), 'not a pdf');
  fs.writeFileSync(path.join(inDir, 'notlar.txt'), 'x');
  await sleep(5000); fs.writeSync(fd, pdf.subarray(100)); fs.closeSync(fd); // longer than settle + poll
  await sleep(7000);
  const out = fs.existsSync(path.join(inDir, 'ustapdf-out')) ? fs.readdirSync(path.join(inDir, 'ustapdf-out')).sort() : [];
  check(out.join() === 'once-damgali.pdf,yavas-damgali.pdf', `outputs: ${out.join(', ')}`);
  check(fs.readdirSync(path.join(inDir, 'processed')).sort().join() === 'once.pdf,yavas.pdf', 'originals moved to processed');
  check(fs.readdirSync(path.join(inDir, 'failed')).join() === 'bozuk.pdf', 'non-PDF moved to failed');
  check(fs.existsSync(path.join(inDir, 'notlar.txt')), 'other files left alone');
  const r = await core.callTool('open_pdf', { path: path.join(inDir, 'ustapdf-out', 'yavas-damgali.pdf') }, ctx);
  check(!r.isError && (await core.callTool('search_text', { query: 'GELDI' }, ctx)).data.count >= 1, 'slowly copied file processed complete, workflow applied');
  list = await call('ustapdf:watch-list');
  check(list[0].processed === 2 && list[0].failed === 1, `stats ${list[0].processed}/${list[0].failed}`);
  await call('ustapdf:watch-enable', list[0].id, false);
  fs.writeFileSync(path.join(inDir, 'durdu.pdf'), pdf); await sleep(4000);
  check(fs.existsSync(path.join(inDir, 'durdu.pdf')), 'paused watcher leaves new files');
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'userData', 'watches.json'), 'utf8'));
  check(saved.watches.length === 1 && saved.watches[0].enabled === false, 'watches persisted');
  await call('ustapdf:watch-remove', list[0].id);
  check((await call('ustapdf:watch-list')).length === 0, 'removed');
  fs.rmSync(tmp, { recursive: true, force: true });
  // the desktop smart-card script must stay the same as the MCP server's (#9)
  const ts = fs.readFileSync(path.join(__dirname, '../../../packages/mcp/src/certstore.ts'), 'utf8');
  const mcpScript = ts.slice(ts.indexOf('String.raw`') + 11, ts.indexOf('`;', ts.indexOf('String.raw`')));
  check(require('../electron/certstore.cjs').CERTSTORE_PS === mcpScript, 'desktop and MCP certificate store scripts match');
  console.log(process.exitCode ? 'WATCH TEST FAILED' : 'WATCH TEST PASSED');
  process.exit();
})();
