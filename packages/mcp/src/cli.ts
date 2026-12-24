#!/usr/bin/env node
import http from 'node:http';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createNodeContext, editorDistDir, terminateOcr } from './host.js';
import { createMcpServer } from './server.js';
import { EditorBridge } from './bridge.js';
import { localOrigin } from './origin.js';
import { veraPdfValidator, VERAPDF_VERSION } from './verapdf.js';
import { createRestApi } from './rest.js';
import { addKey, createAuth, keysFile, loadKeys, revokeKey } from './auth.js';

/** Open a local http URL in the default browser (only ever our own editor address). */
function openUrl(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args as string[], { detached: true, stdio: 'ignore' }).unref();
}

const HELP = `UstaPDF MCP server

Usage: ustapdf-mcp [options]

  --stdio            Speak MCP over stdin/stdout (default; for Claude Desktop, Claude Code, Cursor...)
  --http             Speak MCP over Streamable HTTP at http://127.0.0.1:<port>/mcp
  --port <n>         Port for HTTP, the live editor bridge and the web editor (default 7801)
  --no-bridge        Do not start the live editor bridge / web editor
  --root <dir>       Working folder for relative paths (default: current folder)
  --sandbox          Refuse file paths outside --root
  --tools <list>     "all" or categories: document,inspect,pages,content,annotate,forms,security,convert,model3d,automation
  --api              Serve the REST API at http://<host>:<port>/api/v1/ (OpenAPI at /api/v1/openapi.json)
  --host <addr>      Address to listen on (default 127.0.0.1). Anything else needs API keys.
  --new-api-key <name> [--key-tools a,b] [--key-rate <per minute>]
                     Create an API key (printed once; only its hash is stored), then exit
  --revoke-api-key <name> / --list-api-keys
  --setup            Install veraPDF (PDF/A + PDF/UA validator) and, if missing, Java now, then exit.
                     Otherwise this happens automatically the first time a validation is needed.

Environment: USTAPDF_ROOT, USTAPDF_PORT, USTAPDF_SANDBOX=1, USTAPDF_TOOLS,
             USTAPDF_SOFFICE (LibreOffice), USTAPDF_VERAPDF + USTAPDF_JAVA (own veraPDF),
             USTAPDF_CACHE (default ~/.ustapdf), USTAPDF_OFFLINE=1 (never download),
             USTAPDF_TSA_URL / _USER / _PASSWORD (own time-stamp server), USTAPDF_BACKUP=0,
             USTAPDF_UNDO_MB (undo memory per document, default 512),
             USTAPDF_TRUST_DIR (trusted roots, default ~/.ustapdf/trust), USTAPDF_TRUST_SYSTEM=1,
             USTAPDF_CERTSTORE=0 (no smart-card / Windows store signing),
             USTAPDF_API=1, USTAPDF_HOST, USTAPDF_API_KEYS (comma list), USTAPDF_API_KEYS_FILE
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(name);
const log = (m: string) => process.stderr.write(`[ustapdf] ${m}\n`);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.icc': 'application/octet-stream', '.webmanifest': 'application/manifest+json',
};

async function serveStatic(dir: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  if (!p || p.endsWith(path.sep)) p = path.join(p, 'index.html');
  const full = path.join(dir, p);
  if (!full.startsWith(dir)) { res.writeHead(403).end(); return; }
  try {
    const body = await fsp.readFile(full);
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(body);
  } catch {
    try {
      const body = await fsp.readFile(path.join(dir, 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'] }).end(body);
    } catch { res.writeHead(404).end('not found'); }
  }
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : undefined;
}

async function main() {
  if (has('--help') || has('-h')) { process.stdout.write(HELP); return; }
  if (has('--setup')) {
    // install veraPDF (and Java if missing) now, instead of on first use
    const v = veraPdfValidator({ autoInstall: true, log: (m) => process.stdout.write(`${m}\n`) });
    const rt = await v.ensure();
    process.stdout.write(`veraPDF ${VERAPDF_VERSION}: ${rt.jar}\nJava: ${rt.java}\n`);
    return;
  }
  if (arg('--new-api-key')) {
    const key = await addKey(arg('--new-api-key')!, { tools: arg('--key-tools')?.split(',').map((s) => s.trim()).filter(Boolean), perMinute: Number(arg('--key-rate')) || undefined });
    process.stdout.write(`${key}\n`);
    process.stderr.write(`Stored (hashed) in ${keysFile()}. This is the only time the key is shown.\n`);
    return;
  }
  if (arg('--revoke-api-key')) { const ok = await revokeKey(arg('--revoke-api-key')!); process.stdout.write(ok ? 'revoked\n' : 'no such key\n'); process.exitCode = ok ? 0 : 1; return; }
  if (has('--list-api-keys')) { for (const k of loadKeys()) process.stdout.write(`${k.name}\t${k.created || '(env)'}\t${k.tools?.join(',') ?? 'all tools'}\t${k.perMinute ? `${k.perMinute}/min` : ''}\n`); return; }
  const useHttp = has('--http');
  const useApi = has('--api') || /^(1|true)$/i.test(process.env.USTAPDF_API ?? '');
  const listenHost = arg('--host') ?? process.env.USTAPDF_HOST ?? '127.0.0.1';
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(listenHost);
  const auth = createAuth();
  if (!loopback && (useHttp || useApi) && !auth.enabled) {
    log(`refusing to serve MCP / the API on ${listenHost} without API keys: create one with --new-api-key <name> or set USTAPDF_API_KEYS`);
    process.exit(1);
  }
  const port = Number(arg('--port') ?? process.env.USTAPDF_PORT ?? 7801);
  const root = arg('--root') ?? process.env.USTAPDF_ROOT ?? process.cwd();
  const toolset = arg('--tools') ?? process.env.USTAPDF_TOOLS;
  const ctx = await createNodeContext({ root, sandbox: has('--sandbox') || /^(1|true)$/i.test(process.env.USTAPDF_SANDBOX ?? '') });
  const editorDir = editorDistDir();

  // One HTTP server hosts: the web editor, the live bridge (/bridge) and, in --http mode, MCP (/mcp).
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const rest = useApi ? createRestApi(ctx, { toolset, auth, log }) : undefined;
  // without keys the server is for this machine only: the address asked for must be local (DNS rebinding)
  // and the page asking, if a browser sent the request, must be local too (a website posting a form)
  const localHost = (req: http.IncomingMessage) => ['127.0.0.1', 'localhost', '[::1]'].includes((req.headers.host ?? '').replace(/:\d+$/, '')) && localOrigin(req.headers.origin);
  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (useApi && url.pathname.startsWith('/api/')) {
      if (!auth.enabled && !localHost(req)) { res.writeHead(403).end('forbidden host'); return; }
      await rest!(req, res, url);
      return;
    }
    if (url.pathname === '/mcp' && useHttp) {
      // without keys: DNS-rebinding protection, only local hosts; with keys: the key decides
      if (auth.enabled) {
        const a = auth.check(req);
        if (!a.ok) { res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: a.error }, id: null })); return; }
      } else if (!localHost(req)) { res.writeHead(403).end('forbidden host'); return; }
      try {
        const sid = req.headers['mcp-session-id'] as string | undefined;
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        let transport = sid ? sessions.get(sid) : undefined;
        if (!transport && req.method === 'POST' && isInitializeRequest(body)) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => { sessions.set(id, transport!); },
          });
          transport.onclose = () => { if (transport!.sessionId) sessions.delete(transport!.sessionId); };
          await createMcpServer(ctx, { bridge, toolset, editorUrl: editorDir ? `http://127.0.0.1:${port}/` : undefined, openUrl }).connect(transport);
        }
        if (!transport) { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session' }, id: null })); return; }
        await transport.handleRequest(req, res, body);
      } catch (e: any) {
        log(`http error: ${e?.message ?? e}`);
        if (!res.headersSent) res.writeHead(500).end();
      }
      return;
    }
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, docs: ctx.ws.list().length, editors: bridge?.connected ?? 0 })); return; }
    if (editorDir) return serveStatic(editorDir, req, res);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('UstaPDF MCP server is running. Build apps/editor to serve the web editor here.');
  });

  let bridge: EditorBridge | undefined;
  if (!has('--no-bridge') || useHttp || useApi) {
    // the live bridge edits the server's own documents: never on a public address
    if (!has('--no-bridge') && loopback) bridge = new EditorBridge(ctx, httpServer, log);
    const listening = await new Promise<boolean>((resolve) => {
      httpServer.once('error', (e: any) => { log(`port ${port} unavailable (${e.code}); live editor bridge disabled`); resolve(false); });
      httpServer.listen(port, listenHost, () => resolve(true));
    });
    const shown = loopback ? '127.0.0.1' : listenHost;
    if (listening) log(`editor: http://${shown}:${port}/${editorDir ? '' : ' (editor not built)'}${useHttp ? ` · MCP: http://${shown}:${port}/mcp` : ''}${useApi ? ` · API: http://${shown}:${port}/api/v1/` : ''}${auth.enabled ? ' · API keys required' : ''}`);
    else if (useHttp || useApi) process.exit(1);
    if (!listening) bridge = undefined;
  }

  if (!useHttp && !useApi) {
    const server = createMcpServer(ctx, { bridge, toolset, editorUrl: bridge && editorDir ? `http://127.0.0.1:${port}/` : undefined, openUrl });
    await server.connect(new StdioServerTransport());
    log(`ready on stdio · root ${root}`);
  }

  const shutdown = async () => {
    bridge?.close();
    httpServer.close();
    await terminateOcr().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('close', () => { if (!useHttp && !useApi) shutdown(); });
}

main().catch((e) => { log(`fatal: ${e?.stack ?? e}`); process.exit(1); });
