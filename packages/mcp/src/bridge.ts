import type { Server as HttpServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { localOrigin } from './origin.js';
import { BUILD, BuildInfo, callTool, clientDisplayName, compareBuilds, describeBuild, DocEntry, isPdf, McpClientInfo, fromBase64, toBase64, ToolContext, WorkspaceEvent } from '@ustapdf/core';

/**
 * Live bridge between the MCP workspace and UstaPDF editor windows (browser or desktop).
 * Both sides edit the SAME documents: whatever the AI changes appears in the editor immediately,
 * and documents the user opens or edits in the editor are visible to the AI.
 *
 * Protocol: JSON messages over WebSocket at /bridge (localhost only).
 *
 * Who may connect. The page must be local (origin.ts), and both sides must hold the key this server made
 * when it started: it is in a file only this user can read (the desktop editor reads it) and in the address
 * the server itself opens in the browser. The key never travels: the server sends a challenge, the editor
 * answers with a proof made from the key, and the server's first real message carries its own proof, so an
 * editor does not hand its documents to another program that happens to listen on the port either.
 *   server → editor: challenge { nonce }
 *   editor → server: auth { nonce, proof = HMAC(key, "editor|" + server nonce + "|" + editor nonce) }
 *   server → editor: hello { …, proof = HMAC(key, "server|" + editor nonce + "|" + server nonce) }
 *
 *   server → editor: hello (this server's build and the MCP client that started it), mcpclient, doc, closed, activated, saved, focus
 *   editor → server: client (the editor's build), open, update, close, activate, view, undo, redo, save, validate (→ validated)
 */
export interface EditorView { docId?: string; page?: number; pageCount?: number; selection?: { page: number; text: string; rects?: unknown[] }; tool?: string; at: number }

/** HMAC-SHA256 of the handshake words with the bridge key, base64url. */
export function bridgeProof(key: string, who: 'editor' | 'server', first: string, second: string): string {
  return createHmac('sha256', key).update(`${who}|${first}|${second}`).digest('base64url');
}
const MAX_EDITORS = 8;
const short = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);

export class EditorBridge {
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, string>();
  private seq = 0;
  view: EditorView = { at: 0 };
  /** set when an editor newer than this server connected: the MCP client still runs an old server */
  newerEditor?: BuildInfo;

  /** the MCP client (Claude, Codex, Cursor…) that started this server, once it has introduced itself */
  mcpClient?: McpClientInfo;

  /** Called when the MCP client has introduced itself: editors show its name. */
  setMcpClient(c: McpClientInfo | undefined) {
    if (!c?.name) return;
    this.mcpClient = { name: c.name, version: c.version, title: c.title };
    for (const ws of this.clients.keys()) this.send(ws, { type: 'mcpclient', client: this.mcpClient });
  }

  /** A note for the AI when this server is older than the user's editor, else undefined. */
  get outdatedNote(): string | undefined {
    const e = this.newerEditor;
    const app = clientDisplayName(this.mcpClient) ?? 'the MCP client';
    return e && `Note: this UstaPDF MCP server is older (${describeBuild(BUILD)}) than the user's UstaPDF editor (${describeBuild(e)}). Fixes and new tools in the editor's version are missing here. Tell the user to restart ${app} so it starts the new server (with npx, the command should be "npx -y @ustapdf/mcp@latest"; in Claude Desktop, UstaPDF's "Connect" dialog installs the new extension).`;
  }

  constructor(private ctx: ToolContext, http: HttpServer, private log: (msg: string) => void = () => {}, private key: string = randomBytes(32).toString('base64url')) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 * 1024 });
    http.on('upgrade', (req, socket, head) => {
      // only local pages (or the desktop app) may connect: a website must not drive your PDFs
      if (!(req.url ?? '').startsWith('/bridge') || !localOrigin(req.headers.origin) || this.wss.clients.size >= MAX_EDITORS + 4) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    ctx.ws.on((e) => this.broadcast(e));
  }

  get connected(): number {
    return this.clients.size;
  }

  private send(ws: WebSocket, msg: unknown) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private docMsg(d: DocEntry, label?: string, origin?: string) {
    return { type: 'doc', id: d.id, name: d.name, path: d.path, version: d.version, dirty: d.dirty, ...(d.protection ? { locked: true } : {}), label, origin, canUndo: d.history.length > 0, canRedo: d.future.length > 0, data: toBase64(d.bytes) };
  }

  private accept(ws: WebSocket) {
    const cid = `editor:${++this.seq}`;
    const ws_ = this.ctx.ws;
    // nothing is said and nothing is heard until the other side has shown that it holds the key
    const nonce = randomBytes(24).toString('base64url');
    let known = false;
    const wait = setTimeout(() => { if (!known) ws.close(4401, 'no key'); }, 10000);
    this.send(ws, { type: 'challenge', nonce, server: 'ustapdf-mcp' });
    ws.on('close', () => { clearTimeout(wait); if (this.clients.delete(ws)) this.log(`editor disconnected (${this.clients.size})`); });
    ws.on('message', async (raw) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!known) {
        const theirs = typeof m?.nonce === 'string' ? m.nonce.slice(0, 200) : '';
        const want = Buffer.from(bridgeProof(this.key, 'editor', nonce, theirs));
        const got = Buffer.from(typeof m?.proof === 'string' ? m.proof : '');
        if (m?.type !== 'auth' || !theirs || got.length !== want.length || !timingSafeEqual(got, want) || this.clients.size >= MAX_EDITORS) { ws.close(4401, 'no key'); return; }
        known = true;
        clearTimeout(wait);
        this.clients.set(ws, cid);
        this.log(`editor connected (${this.clients.size})`);
        this.send(ws, { type: 'hello', proof: bridgeProof(this.key, 'server', theirs, nonce), clientId: cid, server: 'ustapdf-mcp', build: BUILD, client: this.mcpClient, activeId: ws_.activeId, docs: ws_.list().map((d) => ws_.summary(d)) });
        for (const d of ws_.list()) this.send(ws, this.docMsg(d));
        return;
      }
      try {
        switch (m.type) {
          case 'client': {
            // what the editor says about itself ends up in front of the AI: only the fields of a build, as short text
            const b = m.build && typeof m.build === 'object' ? { version: short(m.build.version, 20) ?? '', commit: short(m.build.commit, 40) ?? '', time: short(m.build.time, 40) ?? '' } : undefined;
            if (!b?.version || !/^\d+\.\d+\.\d+/.test(b.version)) break;
            m.build = b;
            if (compareBuilds(BUILD, m.build) < 0) {
              this.newerEditor = m.build;
              this.log(`the editor is newer (${describeBuild(m.build)}) than this server (${describeBuild(BUILD)}): restart the MCP client`);
            }
            break;
          }
          case 'open': {
            const bytes = fromBase64(m.data);
            if (!isPdf(bytes)) throw new Error('not a PDF');
            const d = await ws_.add(bytes, short(m.name, 300) ?? 'document.pdf', { path: short(m.path, 2000), origin: cid, dirty: typeof m.dirty === "boolean" ? m.dirty : undefined, protection: m.locked === true ? {} : undefined }); // the editor says whether it was edited
            this.send(ws, { type: 'opened', requestId: m.requestId, id: d.id, name: d.name });
            break;
          }
          case 'update': {
            const d = ws_.get(m.id);
            const bytes = fromBase64(m.data);
            if (!isPdf(bytes)) throw new Error('not a PDF');
            await ws_.commit(d, bytes, short(m.label, 200) ?? 'edit in editor', cid);
            break;
          }
          case 'undo': ws_.undo(m.id, 1, 'editor-cmd'); break;
          case 'redo': ws_.redo(m.id, 1, 'editor-cmd'); break;
          case 'close': ws_.close(m.id, cid); break;
          case 'activate': ws_.activate(m.id, cid); break;
          case 'save': {
            // write to the file the document came from (or m.path), on the server's disk
            // a PDF, saved as a PDF: the editor's Save never writes another kind of file
            if (m.path !== undefined && (typeof m.path !== 'string' || !/\.pdf$/i.test(m.path))) throw new Error('a PDF is saved under a name that ends in .pdf');
            const r = await callTool('save_pdf', { doc: m.id, path: m.path, overwrite: true }, { ...this.ctx, origin: cid });
            if (r.isError) this.send(ws, { type: 'error', requestId: m.requestId, message: r.text });
            break;
          }
          case 'validate': {
            // formal validation (veraPDF) for editors that cannot run Java themselves
            if (!this.ctx.validator) throw new Error('this server has no validator');
            if (m.profile !== undefined && !/^[\w.-]{1,20}$/.test(String(m.profile))) throw new Error('unknown validation profile');
            const report = await this.ctx.validator.validate(fromBase64(m.data), m.profile ?? 'auto');
            this.send(ws, { type: 'validated', requestId: m.requestId, report });
            break;
          }
          case 'view': {
            // shown to the AI by editor_status: plain, bounded values only
            const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
            const sel = m.selection && typeof m.selection === 'object' && num(m.selection.page) !== undefined
              ? { page: num(m.selection.page)!, text: short(m.selection.text, 4000) ?? '', rects: Array.isArray(m.selection.rects) ? m.selection.rects.slice(0, 200) : undefined } : undefined;
            this.view = { docId: short(m.id, 80), page: num(m.page), pageCount: num(m.pageCount), selection: sel, tool: short(m.tool, 40), at: Date.now() };
            break;
          }
        }
      } catch (e: any) {
        this.send(ws, { type: 'error', requestId: m.requestId, message: e?.message ?? String(e) });
      }
    });
  }

  private broadcast(e: WorkspaceEvent) {
    for (const [ws, cid] of this.clients) {
      const own = e.origin === cid; // never echo a client's own change back to it
      switch (e.type) {
        case 'opened':
          if (!own) this.send(ws, this.docMsg(e.doc, 'opened', e.origin));
          break;
        case 'changed':
          if (own) this.send(ws, { type: 'ack', id: e.doc.id, version: e.doc.version, canUndo: e.doc.history.length > 0, canRedo: e.doc.future.length > 0 });
          else this.send(ws, this.docMsg(e.doc, e.label, e.origin));
          break;
        case 'closed': if (!own) this.send(ws, { type: 'closed', id: e.id, origin: e.origin }); break;
        case 'activated': if (!own) this.send(ws, { type: 'activated', id: e.id, origin: e.origin }); break;
        case 'saved': this.send(ws, { type: 'saved', id: e.doc.id, path: e.path ?? e.doc.path, origin: e.origin }); break;
      }
    }
  }

  /** Ask every editor to show a page (and flash areas), e.g. after the AI edited it. */
  focus(docId: string, page: number, rects?: unknown[], message?: string) {
    for (const ws of this.clients.keys()) this.send(ws, { type: 'focus', id: docId, page, rects, message });
  }

  close() {
    for (const ws of this.clients.keys()) ws.close();
    this.wss.close();
  }
}
