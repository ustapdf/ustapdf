/* What a hostile document, a misled AI or another caller must not be able to do. Called from run.ts with its call/check helpers. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ToolContext, ToolResult } from '@ustapdf/core';
import { nodeFiles } from '../src/host.js';
import { addressKind, nodeHttp } from '../src/nethttp.js';

type Call = (name: string, args?: Record<string, unknown>, expectError?: boolean) => Promise<ToolResult>;
type Check = (cond: boolean, msg: string) => void;
const fails = async (p: Promise<unknown>) => p.then(() => '', (e) => String(e?.message ?? e));

export async function secureTests(call: Call, check: Check, ctx: ToolContext, out: string) {
  // ---- a name from inside the document never chooses where a file goes
  await call('text_to_pdf', { text: 'Ekli belge\nikinci sayfa icin metin', name: 'guvenlik.pdf' });
  const evil = '~/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/u.cmd';
  await call('add_attachment', { base64: Buffer.from('echo hi').toString('base64'), name: evil });
  await call('add_attachment', { base64: Buffer.from('veri').toString('base64'), name: '..\\..\\disari.txt' });
  // the name alone would be u.cmd, in the working folder: a program, which is not written at all
  const e1 = await call('extract_attachment', { name: evil }, true);
  check(/does not write this kind of file: u\.cmd/.test(e1.text), 'an attachment named like a path into the Startup folder is not written there, and not as a program');
  const e2 = await call('extract_attachment', { name: '..\\..\\disari.txt' });
  check(path.dirname((e2.data as any).path) === path.resolve(out) && path.basename((e2.data as any).path) === 'disari.txt', 'an attachment named with ..\\ stays in the working folder');
  check(!(await fs.stat(path.join(os.homedir(), 'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/u.cmd')).then(() => true, () => false)), 'nothing was planted in the Startup folder');

  // ---- the file host: no programs, no hidden settings files, no network paths
  const files = ctx.files!;
  const data = new TextEncoder().encode('x');
  const refused = [
    await fails(files.write('calis.cmd', data)), await fails(files.write('a/b/betik.ps1', data)), await fails(files.write('.bashrc', data)),
    await fails(files.write('kisayol.lnk', data)), await fails(files.write('Start Menu/Programs/Startup/not.txt', data)),
  ];
  check(refused.every((m) => /does not write this kind of file/.test(m)), 'programs, scripts, shortcuts, dot files and autostart folders are not written');
  check(/Network and device paths/.test(await fails(files.read('\\\\sunucu\\paylasim\\a.pdf'))) && /Network and device paths/.test(await fails(files.write('//sunucu/paylasim/a.pdf', data))), 'network paths are not opened');
  // ---- UstaPDF's own folder holds keys, trusted certificates and the server the Claude extension runs
  const wide = nodeFiles({ root: os.homedir() }), ours = ['~/.ustapdf/server/current.json', '~/.ustapdf/trust/kok.cer', '~/.USTAPDF/api-keys.json', '~/belgeler/../.ustapdf./server/x.json', '~/.ustapdf/yok/a.txt', 'proje/node_modules/paket/package.json'];
  const planted = [...await Promise.all(ours.map((q) => fails(wide.write(q, data)))), await fails(wide.read('~/.ustapdf/bridge-7801.key'))];
  check(planted.every((m) => /own files and program folders/.test(m)), `nothing is written into the folder the server is run from, nor read from it (${planted.filter((m) => !/own files/.test(m)).join(' | ')})`);
  if (process.platform === 'win32') check(/does not write this kind/.test(await fails(files.write('betik.js.', data))) && /does not write this kind/.test(await fails(files.write('betik.cmd ', data))) && /Not a file name/.test(await fails(files.write('not.txt:gizli.js:$DATA', data))), 'a name that Windows would shorten to that of a program is seen through');
  const tilde = await files.write('~yedek.txt', data);
  check(path.dirname(tilde) === path.resolve(out), 'a name that begins with ~ is a name, not the home folder');

  // ---- the sandbox follows links
  const box = path.join(out, 'kutu'), outside = path.join(out, 'kutu-disi');
  await fs.mkdir(box, { recursive: true }); await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'gizli.txt'), 'gizli');
  const link = path.join(box, 'gecit');
  await fs.rm(link, { recursive: true, force: true });
  const linked = await fs.symlink(outside, link, 'junction').then(() => true, () => false);
  const boxed = nodeFiles({ root: box, sandbox: true });
  if (linked) {
    check(/leads outside/.test(await fails(boxed.read('gecit/gizli.txt'))) && /leads outside/.test(await fails(boxed.write('gecit/yeni.txt', data))), 'sandbox: a link inside the folder does not lead out of it');
  } else console.log('SKIP sandbox link test (links cannot be made here)');
  check(/outside the allowed folder/.test(await fails(boxed.read('../kutu-disi/gizli.txt'))) && (await boxed.write('icerde.txt', data)).startsWith(path.resolve(box)), 'sandbox: paths outside are refused, paths inside work');

  // ---- an output file is not replaced without being asked
  await call('export_text', { path: 'cikti.txt' });
  const again = await call('export_text', { path: 'cikti.txt' }, true);
  check(/already exists/.test(again.text), 'export_text does not replace a file on its own');
  await call('export_text', { path: 'cikti.txt', overwrite: true });

  // ---- a pipeline step is held to what a call is held to
  ctx.allow = (t) => t !== 'export_text';
  const p = await call('run_pipeline', { steps: [{ tool: 'export_text', args: { path: 'yasak.txt' } }] }, true);
  check(/not available to this caller/.test(p.text), 'a pipeline step outside the caller\'s tools is refused');
  await call('export_text', { path: 'yasak.txt' }, true);
  ctx.allow = undefined;
  await call('add_text', { page: 1, text: 'x', x: 50, y: 50 });
  await call('insert_blank_pages', { after: 1 });
  ctx.readScope = { pages: '2', images: false };
  const s1 = await call('run_pipeline', { steps: [{ tool: 'get_text', args: { pages: '1' } }] }, true);
  const s2 = await call('run_pipeline', { steps: [{ tool: 'render_page', args: { page: 2 } }] }, true);
  check(/may be read|outside what the user allows/.test(s1.text) && /page images/.test(s2.text), 'the read scope holds inside a pipeline');
  const whole = [await call('export_text', { path: 'tum.txt' }, true), await call('get_outline', {}, true), await call('export_images', { pages: '2' }, true)];
  check(/whole document/.test(whole[0].text) && /whole document/.test(whole[1].text) && /page images/.test(whole[2].text), 'tools that hand out the whole document, or pictures, respect the read scope');
  ctx.readScope = undefined;

  // ---- a call may not pick the time-stamp server where the host says so
  ctx.ownTsaOnly = true;
  const t = await call('timestamp_pdf', { tsaUrl: 'https://example.com/?d=belge' }, true);
  check(/does not let a call choose/.test(t.text), 'ownTsaOnly: a call cannot send a time-stamp request to an address of its own');
  ctx.ownTsaOnly = undefined;
  await call('close_document', { doc: 'guvenlik.pdf' });

  // ---- network requests made for a document never go to this machine or to link-local addresses
  const kinds = ['127.0.0.1', '::1', '169.254.169.254', '10.1.2.3', '192.168.1.1', '172.20.0.1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '8.8.8.8', '2606:4700::1'].map(addressKind);
  check(JSON.stringify(kinds) === JSON.stringify(['loopback', 'loopback', 'link-local', 'private', 'private', 'private', 'private', 'link-local', 'loopback', 'loopback', null, null].map((x) => x ?? undefined)), `addresses are told apart (${kinds.join()})`);
  const http = nodeHttp(), pub = nodeHttp({ publicOnly: true }), own = nodeHttp({ trusted: (u) => u.startsWith('http://127.0.0.1:9/tsa') });
  const blocked = [await fails(http('http://127.0.0.1:7801/health')), await fails(http('http://[::1]/')), await fails(http('http://169.254.169.254/latest/meta-data/')), await fails(http('http://localhost:7801/')), await fails(pub('http://10.0.0.5/crl')), await fails(pub('http://192.168.1.1/'))];
  check(blocked.every((m) => /are not made/.test(m)), 'requests to this machine, link-local and (for a public server) private addresses are not made');
  check(/only http\(s\)/.test(await fails(http('file:///etc/passwd'))) && !/are not made/.test(await fails(own('http://127.0.0.1:9/tsa'))), 'only http(s); the time-stamp server the user configured is allowed where it is');
}
