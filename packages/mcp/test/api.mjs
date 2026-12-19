import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
// REST API and API keys end to end, against the built server (npm run build first).
const CLI = path.resolve(import.meta.dirname, '../dist/cli.js');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ustapdf-api-'));
const env = { ...process.env, USTAPDF_API_KEYS_FILE: path.join(tmp, "keys.json"), USTAPDF_OFFLINE: '1' };
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) process.exitCode = 1; };
// refuses a public address without keys
const pub = spawn(process.execPath, [CLI, '--api', '--host', '0.0.0.0', '--port', '7833'], { env: { ...env, USTAPDF_API_KEYS_FILE: path.join(tmp, 'none.json') } });
const code = await new Promise((r) => pub.on('exit', r));
check(code === 1, 'public address without API keys is refused');
const key = execFileSync(process.execPath, [CLI, '--new-api-key', 'test', '--key-rate', '50'], { env }).toString().trim();
const ro = execFileSync(process.execPath, [CLI, '--new-api-key', 'salt-okur', '--key-tools', 'get_info,get_text'], { env }).toString().trim();
check(/^upk_/.test(key) && !require_has(key), 'key created, only its hash stored');
function require_has(k) { return (/** @type {string} */ (execFileSync(process.execPath, ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"))', env.USTAPDF_API_KEYS_FILE]).toString())).includes(k); }
const srv = spawn(process.execPath, [CLI, '--api', '--no-bridge', '--port', '7833'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
await new Promise((r) => srv.stderr.on('data', (d) => { if (/API:/.test(String(d))) r(); }));
const B = 'http://127.0.0.1:7833/api/v1';
const H = { authorization: `Bearer ${key}` };
check((await fetch(`${B}/openapi.json`)).ok, 'OpenAPI document is public');
const spec = await (await fetch(`${B}/openapi.json`)).json();
check(spec.paths['/api/v1/rotate_pages']?.post && !spec.paths['/api/v1/undo'], `OpenAPI has ${Object.keys(spec.paths).length} tool paths`);
check((await fetch(`${B}/text_to_pdf`, { method: 'POST', body: '{}' })).status === 401, 'no key → 401');
// make a PDF, then rotate it with multipart and get the PDF back
const made = await (await fetch(`${B}/text_to_pdf`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ args: { text: 'Merhaba dünya\nİkinci satır' } }) })).json();
check(made.ok && made.document?.pdf, 'JSON request returns the new PDF (base64)');
const pdf = Buffer.from(made.document.pdf, 'base64');
const fd = new FormData();
fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'a.pdf');
fd.append('args', JSON.stringify({ pages: '1', angle: 90 }));
const rot = await fetch(`${B}/rotate_pages`, { method: 'POST', headers: { ...H, accept: 'application/pdf' }, body: fd });
const rotBytes = Buffer.from(await rot.arrayBuffer());
check(rot.headers.get('content-type') === 'application/pdf' && rotBytes.subarray(0, 5).toString() === '%PDF-', 'multipart in, PDF out');
const info = await (await fetch(`${B}/get_info`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ file: rotBytes.toString('base64') }) })).json();
check(/rot 90/.test(info.text), 'the rotation is in the returned file');
const fdTxt = new FormData();
fdTxt.append('file', new Blob(['Merhaba REST\nikinci satır'], { type: 'text/plain' }), 'not.txt');
fdTxt.append('args', JSON.stringify({ path: 'not.txt' }));
const conv = await (await fetch(`${B}/convert_to_pdf`, { method: 'POST', headers: H, body: fdTxt })).json();
check(conv.ok && conv.document?.pages === 1, `a non-PDF upload goes to tools that read files (convert_to_pdf)${conv.ok ? '' : `: ${conv.text}`}`);
const disk = await (await fetch(`${B}/open_pdf`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ args: { path: 'C:/Windows/win.ini' } }) })).json();
check(!disk.ok && /No uploaded file/.test(disk.text), 'the server disk is not readable');
const bad = await (await fetch(`${B}/replace_text`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ file: pdf.toString('base64'), args: { find: 'yok', replace: 'x' } }) })).json();
check(!bad.ok && bad.data?.error?.next, 'tool errors carry why/next');
const job = await (await fetch(`${B}/get_text?async=1`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ file: pdf.toString('base64') }) })).json();
let st; for (let i = 0; i < 20; i++) { st = await (await fetch(`${B}/jobs/${job.id}`, { headers: H })).json(); if (st.status !== 'running') break; await new Promise((r) => setTimeout(r, 200)); }
check(st.status === 'done' && /İkinci satır/.test(st.result.text), 'async job');
const ro1 = await fetch(`${B}/rotate_pages`, { method: 'POST', headers: { authorization: `Bearer ${ro}`, 'content-type': 'application/json' }, body: JSON.stringify({ file: pdf.toString('base64') }) });
const ro2 = await fetch(`${B}/get_info`, { method: 'POST', headers: { 'x-api-key': ro, 'content-type': 'application/json' }, body: JSON.stringify({ file: pdf.toString('base64') }) });
check(ro1.status === 403 && ro2.ok, 'per-key tool allow-list');
srv.kill();
rmSync(tmp, { recursive: true, force: true });
console.log(process.exitCode ? 'API TEST FAILED' : 'API TEST PASSED');
