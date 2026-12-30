/*
 * REST API (#27): every tool as POST /api/v1/<tool>, with an OpenAPI document generated from the
 * same zod schemas the MCP server uses.
 *
 * Each request runs in its own workspace with an in-memory file store: the uploaded files are the
 * only files a tool can read, and files a tool writes come back in the response. The server's own
 * disk is never touched, so the API can be exposed (with API keys, see auth.ts) safely.
 */
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { availableTools, callTool, isPdf, PdfToolError, toBase64, toolJsonSchema, Workspace, type FileHost, type ToolContext, type ToolDef, type ToolResult } from '@ustapdf/core';
import { nodeHttp } from './nethttp.js';
import { nodeFonts, sameServer } from './host.js';
import type { ApiAuth } from './auth.js';

const MAX_BODY = 200 * 1024 * 1024;

/** Files of one request: uploads are readable by name, writes are collected for the response. */
class MemoryFiles implements FileHost {
  out = new Map<string, Uint8Array>();
  constructor(private inputs: Map<string, Uint8Array>) {}
  basename(p: string) { return p.split(/[\\/]/).pop() ?? p; }
  async read(p: string) {
    const b = this.out.get(this.basename(p)) ?? this.inputs.get(this.basename(p));
    if (!b) throw new PdfToolError(`No uploaded file named "${this.basename(p)}"`, { next: `upload it with the request (multipart field or "files" in JSON); uploaded: ${[...this.inputs.keys()].join(', ') || 'none'}` });
    return b;
  }
  async write(p: string, bytes: Uint8Array) { const n = this.basename(p); this.out.set(n, bytes); return n; }
}

interface Job { id: string; status: 'running' | 'done' | 'failed'; created: number; owner?: string; result?: unknown; pdf?: Uint8Array; name?: string }
const MAX_JOBS = 100;

export interface RestOptions {
  toolset?: string;
  auth: ApiAuth;
  log: (m: string) => void;
}

export function createRestApi(base: ToolContext, o: RestOptions) {
  const apiCertStore = /^(1|true|yes)$/i.test(process.env.USTAPDF_API_CERTSTORE ?? '');
  const cats = o.toolset && o.toolset !== 'all' && o.toolset !== 'core' ? new Set(o.toolset.split(',').map((s) => s.trim())) : undefined;
  const list = availableTools({ files: true, engine: !!base.engine, ocr: !!base.engine?.ocr })
    .filter((t) => !cats || cats.has(t.category) || t.category === 'document')
    // tools about the server's own state make no sense per request
    .filter((t) => !['list_documents', 'select_document', 'close_document', 'undo', 'redo', 'get_history', 'batch_process', 'save_workflow', 'delete_workflow', 'list_workflows', 'run_workflow', 'search_folder'].includes(t.name))
    // signing with the certificates of the machine the server runs on is the operator's to switch on
    .filter((t) => base.certStore && apiCertStore ? true : t.name !== 'list_signing_certificates');
  // a request is someone else's: it gets the engine and the fonts shipped with UstaPDF, its own uploads as files,
  // and network access to public addresses only. Nothing of the operator's is passed on unless named here.
  const publicHttp = nodeHttp({ publicOnly: true, trusted: (u) => !!base.tsa?.url && sameServer(u, base.tsa.url) });
  const byName = new Map(list.map((t) => [t.name, t]));
  const jobs = new Map<string, Job>();
  const purge = () => { for (const [id, j] of jobs) if (Date.now() - j.created > 3600e3) jobs.delete(id); };
  setInterval(purge, 10 * 60e3).unref();

  async function run(tool: ToolDef, args: Record<string, unknown>, uploads: Map<string, Uint8Array>, main: { name: string; bytes: Uint8Array; password?: string } | undefined, allows: (t: string) => boolean) {
    const files = new MemoryFiles(uploads);
    const ctx: ToolContext = {
      ws: new Workspace(), files, origin: 'api', backups: false,
      engine: base.engine, validator: base.validator, office: base.office, trustRoots: base.trustRoots, tsa: base.tsa,
      fonts: nodeFonts(files), // a font named by a path is one of the uploads, never a file of the server
      http: publicHttp,
      certStore: apiCertStore ? base.certStore : undefined,
      allow: (t) => byName.has(t) && allows(t), // also for the steps of a pipeline
    };
    // the uploaded "file" is the document to work on only for tools that take one
    const takesDoc = 'doc' in ((toolJsonSchema(tool) as any).properties ?? {});
    if (main && takesDoc && isPdf(main.bytes)) {
      const r = await callTool('open_pdf', { base64: toBase64(main.bytes), name: main.name, ...(main.password ? { password: main.password } : {}) }, { ...ctx, allow: undefined }); // loading the upload is the request itself, not a tool the key chose
      if (r.isError) return { r, ctx, files, changed: false };
    }
    const v0 = ctx.ws.list().map((d) => `${d.id}:${d.version}`).join();
    const r = await callTool(tool.name, args, ctx);
    const changed = ctx.ws.list().map((d) => `${d.id}:${d.version}`).join() !== v0;
    return { r, ctx, files, changed };
  }

  function result(x: Awaited<ReturnType<typeof run>>) {
    const d = x.changed && x.ctx.ws.activeId ? x.ctx.ws.get() : undefined;
    const r: ToolResult = x.r;
    return {
      body: {
        ok: !r.isError, text: r.text, data: r.data ?? null, warnings: r.warnings,
        images: r.images?.map((i) => ({ mimeType: i.mimeType, data: toBase64(i.data) })),
        document: d ? { name: d.name, pages: d.pageCount, pdf: toBase64(d.bytes) } : undefined,
        files: x.files.out.size ? Object.fromEntries([...x.files.out].map(([n, b]) => [n, toBase64(b)])) : undefined,
      },
      pdf: d && { name: d.name, bytes: d.bytes },
    };
  }

  function openapi(host: string) {
    const paths: Record<string, unknown> = {};
    for (const t of list) {
      const schema = toolJsonSchema(t) as any;
      delete schema.properties?.doc;
      if (schema.required) schema.required = schema.required.filter((r: string) => r !== 'doc');
      paths[`/api/v1/${t.name}`] = {
        post: {
          operationId: t.name, summary: t.title, description: t.description, tags: [t.category],
          parameters: [
            { name: 'async', in: 'query', schema: { type: 'boolean' }, description: 'Return 202 with a job id at once; poll /api/v1/jobs/{id}' },
            { name: 'output', in: 'query', schema: { type: 'string', enum: ['json', 'pdf'] }, description: 'pdf: answer with the resulting PDF itself (also with Accept: application/pdf)' },
          ],
          requestBody: {
            content: {
              'application/json': { schema: { type: 'object', properties: { args: schema, file: { type: 'string', format: 'byte', description: 'The PDF to work on (base64)' }, fileName: { type: 'string' }, filePassword: { type: 'string', description: 'Password to open the PDF, if it has one' }, files: { type: 'object', additionalProperties: { type: 'string', format: 'byte' }, description: 'Other files the arguments name (images, certificates…), by file name' } } } },
              'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, args: { type: 'string', description: 'JSON of the tool arguments' } }, additionalProperties: { type: 'string', format: 'binary' } } },
            },
          },
          responses: {
            200: { description: 'Result', content: { 'application/json': { schema: { $ref: '#/components/schemas/Result' } }, 'application/pdf': { schema: { type: 'string', format: 'binary' } } } },
            202: { description: 'Job started (async=true)' }, 400: { description: 'Tool error, with why / next' }, 401: { description: 'API key missing or wrong' }, 403: { description: 'Tool not allowed for this key' }, 429: { description: 'Rate limit' },
          },
        },
      };
    }
    return {
      openapi: '3.1.0',
      info: { title: 'UstaPDF API', version: '1', description: 'Every UstaPDF tool over HTTP. Send the PDF with the request; the changed PDF comes back. Nothing is stored on the server.' },
      servers: [{ url: `http://${host}` }],
      security: o.auth.enabled ? [{ apiKey: [] }] : [],
      components: {
        securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer <key> (or X-API-Key: <key>)' } },
        schemas: { Result: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, data: {}, warnings: { type: 'array', items: { type: 'string' } }, images: { type: 'array' }, document: { type: 'object', properties: { name: { type: 'string' }, pages: { type: 'integer' }, pdf: { type: 'string', format: 'byte' } } }, files: { type: 'object' } } } },
      },
      paths,
    };
  }

  function docsPage(host: string) {
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
    const rows = list.map((t) => `<tr><td><code>POST /api/v1/${t.name}</code></td><td>${esc(t.title)}</td><td>${esc(t.description.slice(0, 220))}${t.description.length > 220 ? '…' : ''}</td></tr>`).join('');
    return `<!doctype html><meta charset="utf-8"><title>UstaPDF API</title><style>body{font:14px system-ui;margin:24px;max-width:1100px}td{border-top:1px solid #ddd;padding:6px;vertical-align:top}code,pre{background:#f4f4f4;padding:2px 4px}</style>
<h1>UstaPDF API</h1><p>${list.length} tools. OpenAPI: <a href="/api/v1/openapi.json">/api/v1/openapi.json</a>. Send the PDF with each request; nothing is stored.${o.auth.enabled ? ' Every request needs <code>Authorization: Bearer &lt;key&gt;</code>.' : ''}</p>
<pre>curl -F file=@sozlesme.pdf -F 'args={"pages":"1","angle":90}' -H 'Accept: application/pdf' http://${esc(host)}/api/v1/rotate_pages -o donmus.pdf
curl -H 'Content-Type: application/json' -d '{"args":{"query":"IBAN"},"file":"'$(base64 -w0 a.pdf)'"}' http://${esc(host)}/api/v1/search_text</pre>
<table>${rows}</table>`;
  }

  /** Handles /api/v1/*; returns false for other paths. */
  return async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/api/')) return false;
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(body));
    };
    const host = req.headers.host ?? 'localhost';
    const path = url.pathname.replace(/^\/api\/v1\/?/, '');
    if (req.method === 'GET' && path === 'openapi.json') { send(200, openapi(host)); return true; }
    if (req.method === 'GET' && (path === '' || path === 'docs')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(docsPage(host)); return true; }

    const who = o.auth.check(req);
    if (!who.ok) { send(who.status, { ok: false, text: who.error }, who.status === 429 ? { 'retry-after': '60' } : {}); return true; }

    if (req.method === 'GET' && path === 'tools') { send(200, list.filter((t) => who.allows(t.name)).map((t) => ({ name: t.name, title: t.title, category: t.category, description: t.description, input: toolJsonSchema(t) }))); return true; }
    if (req.method === 'GET' && path.startsWith('jobs/')) {
      purge();
      const j = jobs.get(path.slice(5));
      if (!j || j.owner !== who.name) { send(404, { ok: false, text: 'No such job (jobs are kept for an hour)' }); return true; }
      if (j.status === 'done' && j.pdf && wantsPdf(req, url)) { sendPdf(res, j.name!, j.pdf); return true; }
      send(200, { id: j.id, status: j.status, result: j.result });
      return true;
    }
    const tool = byName.get(path);
    if (req.method !== 'POST' || !tool) { send(404, { ok: false, text: `Unknown endpoint ${req.method} ${url.pathname}`, next: 'GET /api/v1/ lists the tools' }); return true; }
    if (!who.allows(tool.name)) { send(403, { ok: false, text: `This API key may not use ${tool.name}` }); return true; }

    let input: Awaited<ReturnType<typeof parseRequest>>;
    try { input = await parseRequest(req); } catch (e: any) { send(400, { ok: false, text: e?.message ?? String(e) }); return true; }

    const go = () => run(tool, input.args, input.uploads, input.main, who.allows);
    if (/^(1|true)$/i.test(url.searchParams.get('async') ?? '')) {
      purge();
      if (jobs.size >= MAX_JOBS) { send(429, { ok: false, text: 'Too many jobs are waiting; try again later' }, { 'retry-after': '60' }); return true; }
      const job: Job = { id: randomUUID(), status: 'running', created: Date.now(), owner: who.name };
      jobs.set(job.id, job);
      go().then((x) => { const r = result(x); job.status = x.r.isError ? 'failed' : 'done'; job.result = r.body; job.pdf = r.pdf?.bytes; job.name = r.pdf?.name; },
        (e) => { job.status = 'failed'; job.result = { ok: false, text: e?.message ?? String(e) }; });
      send(202, { id: job.id, status: 'running', statusUrl: `/api/v1/jobs/${job.id}` }, { location: `/api/v1/jobs/${job.id}` });
      return true;
    }
    try {
      const x = await go();
      const r = result(x);
      o.log(`api ${who.name ?? '-'} ${tool.name} ${x.r.isError ? 'error' : 'ok'}`);
      if (!x.r.isError && r.pdf && wantsPdf(req, url)) sendPdf(res, r.pdf.name, r.pdf.bytes);
      else send(x.r.isError ? 400 : 200, r.body);
    } catch (e: any) {
      send(500, { ok: false, text: e?.message ?? String(e) });
    }
    return true;
  };
}

function wantsPdf(req: http.IncomingMessage, url: URL) {
  return url.searchParams.get('output') === 'pdf' || /application\/pdf/.test(req.headers.accept ?? '');
}

function sendPdf(res: http.ServerResponse, name: string, bytes: Uint8Array) {
  res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'content-length': String(bytes.byteLength) }).end(Buffer.from(bytes));
}

async function readAll(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) throw new Error('Request too large (200 MB at most)');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function parseRequest(req: http.IncomingMessage) {
  const type = req.headers['content-type'] ?? '';
  const raw = await readAll(req);
  const uploads = new Map<string, Uint8Array>();
  let args: Record<string, unknown> = {};
  let main: { name: string; bytes: Uint8Array; password?: string } | undefined;
  let filePassword: string | undefined;
  if (/multipart\/form-data/i.test(type)) {
    const form = await new Request('http://local/', { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(raw) }).formData();
    for (const [k, v] of form as unknown as Iterable<[string, string | Blob & { name?: string }]>) {
      if (typeof v === 'string') {
        if (k === 'args') { try { args = JSON.parse(v); } catch { throw new Error('"args" must be JSON'); } }
        else if (k === 'filePassword') filePassword = v;
        else args[k] = v;
        continue;
      }
      const bytes = new Uint8Array(await v.arrayBuffer());
      const name = v.name || k;
      if (k === 'file' && !main) main = { name, bytes };
      else uploads.set(name, bytes);
    }
  } else if (raw.length) {
    let body: any;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new Error('Send JSON ({"args": {...}, "file": "<base64>"}) or multipart/form-data'); }
    args = body.args ?? {};
    if (body.file) main = { name: body.fileName ?? 'document.pdf', bytes: new Uint8Array(Buffer.from(body.file, 'base64')) };
    filePassword = body.filePassword;
    for (const [n, b64] of Object.entries<string>(body.files ?? {})) uploads.set(n, new Uint8Array(Buffer.from(b64, 'base64')));
  }
  if (main) { uploads.set(main.name, main.bytes); main.password = filePassword; }
  return { args, uploads, main };
}
