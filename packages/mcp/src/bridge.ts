import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { BUILD, BuildInfo, callTool, clientDisplayName, compareBuilds, describeBuild, DocEntry, McpClientInfo, fromBase64, toBase64, ToolContext, WorkspaceEvent } from '@ustapdf/core';

/**
 * Live bridge between the MCP workspace and UstaPDF editor windows (browser or desktop).
 * Both sides edit the SAME documents: whatever the AI changes appears in the editor immediately,
 * and documents the user opens or edits in the editor are visible to the AI.
 *
 * Protocol: JSON messages over WebSocket at /bridge (localhost only).
 *   server → editor: hello (this server's build and the MCP client that started it), mcpclient, doc, closed, activated, saved, focus
 *   editor → server: client (the editor's build), open, update, close, activate, view, undo, redo, save, validate (→ validated)
 */
export interface EditorView { docId?: string; page?: number; pageCount?: number; selection?: { page: number; text: string; rects?: unknown[] }; tool?: string; at: number }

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

  constructor(private ctx: ToolContext, http: HttpServer, private log: (msg: string) => void = () => {}) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 * 1024 });
    http.on('upgrade', (req, socket, head) => {
      if (!(req.url ?? '').startsWith('/bridge') || !this.originAllowed(req)) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    ctx.ws.on((e) => this.broadcast(e));
  }

  /** Only local pages (or the desktop app) may connect: a random website must not drive your PDFs. */
  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin || origin === 'null' || origin.startsWith('file://') || origin.startsWith('app://')) return true;
    try {
      const h = new URL(origin).hostname;
      return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
    } catch {
      return false;
    }
  }

  get connected(): number {
    return this.clients.size;
  }

  private send(ws: WebSocket, msg: unknown) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private docMsg(d: DocEntry, label?: string, origin?: string) {
    return { type: 'doc', id: d.id, name: d.name, path: d.path, version: d.version, dirty: d.dirty, label, origin, canUndo: d.history.length > 0, canRedo: d.future.length > 0, data: toBase64(d.bytes) };
  }

  private accept(ws: WebSocket) {
    const cid = `editor:${++this.seq}`;
    this.clients.set(ws, cid);
    this.log(`editor connected (${this.clients.size})`);
    const ws_ = this.ctx.ws;
    this.send(ws, { type: 'hello', clientId: cid, server: 'ustapdf-mcp', build: BUILD, client: this.mcpClient, activeId: ws_.activeId, docs: ws_.list().map((d) => ws_.summary(d)) });
    for (const d of ws_.list()) this.send(ws, this.docMsg(d));
    ws.on('close', () => { this.clients.delete(ws); this.log(`editor disconnected (${this.clients.size})`); });
    ws.on('message', async (raw) => {
      let m: any;
      try { m = JSON.parse(String(raw)); } catch { return; }
      try {
        switch (m.type) {
          case 'client': {
            if (compareBuilds(BUILD, m.build) < 0) {
              this.newerEditor = m.build;
              this.log(`the editor is newer (${describeBuild(m.build)}) than this server (${describeBuild(BUILD)}): restart the MCP client`);
            }
            break;
          }
          case 'open': {
            const d = await ws_.add(fromBase64(m.data), m.name ?? 'document.pdf', { path: m.path, origin: cid, dirty: typeof m.dirty === "boolean" ? m.dirty : undefined }); // the editor says whether it was edited
            this.send(ws, { type: 'opened', requestId: m.requestId, id: d.id, name: d.name });
            break;
          }
          case 'update': {
            const d = ws_.get(m.id);
            await ws_.commit(d, fromBase64(m.data), m.label ?? 'edit in editor', cid);
            break;
          }
          case 'undo': ws_.undo(m.id, 1, 'editor-cmd'); break;
          case 'redo': ws_.redo(m.id, 1, 'editor-cmd'); break;
          case 'close': ws_.close(m.id, cid); break;
          case 'activate': ws_.activate(m.id, cid); break;
          case 'save': {
            // write to the file the document came from (or m.path), on the server's disk
            const r = await callTool('save_pdf', { doc: m.id, path: m.path, overwrite: true }, { ...this.ctx, origin: cid });
            if (r.isError) this.send(ws, { type: 'error', requestId: m.requestId, message: r.text });
            break;
          }
          case 'validate': {
            // formal validation (veraPDF) for editors that cannot run Java themselves
            if (!this.ctx.validator) throw new Error('this server has no validator');
            const report = await this.ctx.validator.validate(fromBase64(m.data), m.profile ?? 'auto');
            this.send(ws, { type: 'validated', requestId: m.requestId, report });
            break;
          }
          case 'view': this.view = { docId: m.id, page: m.page, pageCount: m.pageCount, selection: m.selection, tool: m.tool, at: Date.now() }; break;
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
