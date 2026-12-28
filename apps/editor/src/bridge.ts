/* Live link to the UstaPDF MCP server: Claude Desktop / Claude Code edit the documents open here. */
import { BUILD, BuildInfo, compareBuilds, fromBase64, McpClientInfo, toBase64, ValidationReport } from '@ustapdf/core';
import { app, activeDoc } from './app';
import { ws } from './host';
import { t } from './i18n';
import { toast } from './ui';

const ORIGIN = 'bridge';
let sock: WebSocket | undefined;
let connected = false;
let retry: any;
const toRemote = new Map<string, string>(); // local id -> server id
const toLocal = new Map<string, string>();
const pending = new Map<string, string>(); // requestId -> local id
let seq = 0;
let inbox: Promise<void> = Promise.resolve();
let serverActive: string | undefined;
/** how this editor's build compares with the server's: -1 the editor is older, 1 the server is older */
export interface BridgeVersions { cmp: number; server?: BuildInfo; client?: McpClientInfo; /** the server could not show that it is the user's own (an old server, or another program on the port): nothing was exchanged */ refused?: boolean }
let onStatus: (on: boolean, v?: BridgeVersions) => void = () => {};
let versions: BridgeVersions | undefined;

/** The link as last reported: connected, the server's build compared with this editor's, the AI app. */
export function bridgeState() {
  return { connected, versions };
}
const requests = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();

export const bridge = {
  get connected() { return connected; },
  remoteId: (local: string) => toRemote.get(local),
  /** ask the server to write the document to its file (the file it was opened from, or path) */
  save(localId: string, path?: string): boolean {
    const id = toRemote.get(localId);
    if (!connected || !id) return false;
    send({ type: 'save', id, path });
    return true;
  },
  /** formal validation (veraPDF) on the MCP server */
  validate(bytes: Uint8Array, profile: string): Promise<ValidationReport> {
    if (!connected) return Promise.reject(new Error('not connected to the UstaPDF MCP server'));
    const requestId = `v${++seq}`;
    return new Promise((resolve, reject) => {
      requests.set(requestId, { resolve, reject });
      send({ type: 'validate', requestId, profile, data: toBase64(bytes) });
    });
  },
};

const port = () => { const p = localStorage.getItem('ustapdf.bridgePort') ?? ''; return /^\d{1,5}$/.test(p) ? p : '7801'; };

function url(): string {
  // a development server (only) can be pointed elsewhere, e.g. at a test server, with VITE_USTAPDF_BRIDGE in
  // .env.development.local or localStorage: never read by a release build, which talks to this machine only
  const env = (import.meta as any).env;
  const custom = env?.DEV ? localStorage.getItem('ustapdf.bridge') ?? env.VITE_USTAPDF_BRIDGE : undefined;
  if (custom) return custom;
  // served by the MCP server itself: same origin
  if (location.protocol.startsWith('http') && location.pathname.startsWith('/') && location.port === port()) {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/bridge`;
  }
  return `ws://127.0.0.1:${port()}/bridge`;
}

/*
 * Whose server is it? The server makes a key when it starts. The desktop editor reads it from a file only this
 * user can read; the browser editor gets it in the address the server itself opens (#key=…, taken out of the
 * address at once). The key never travels: each side proves it holds it (HMAC over two fresh nonces). Until
 * the server has proved it, the editor sends nothing and takes nothing, so another program listening on the
 * port — or another user of this computer — gets no document.
 */
const fromAddress = /[#&]key=([\w-]{20,200})/.exec(location.hash)?.[1];
if (fromAddress) {
  try { sessionStorage.setItem('ustapdf.bridgeKey', fromAddress); } catch { /* private mode: kept for this page only */ }
  history.replaceState(null, '', location.pathname + location.search);
}
async function bridgeKey(): Promise<string | undefined> {
  const desk = (window as any).ustapdfDesktop;
  if (desk?.bridgeKey) return (await desk.bridgeKey(Number(port())).catch(() => null)) ?? undefined;
  let kept: string | null = null;
  try { kept = sessionStorage.getItem('ustapdf.bridgeKey'); } catch { /* none */ }
  return fromAddress ?? kept ?? undefined;
}
async function proof(key: string, who: 'editor' | 'server', first: string, second: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(`${who}|${first}|${second}`)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** this connection: has the server proved itself, and the two nonces of the handshake */
let trusted = false;
let myNonce = '', theirNonce = '', keyInUse: string | undefined;
let wait = 4000; // before the next try

function send(m: unknown, before = false) {
  if (sock?.readyState === WebSocket.OPEN && (trusted || before)) sock.send(JSON.stringify(m));
}

export function startBridge(statusCb: (on: boolean, v?: BridgeVersions) => void) {
  onStatus = statusCb;
  connect();
  ws.on((e) => {
    if (!connected || e.origin === ORIGIN) return;
    switch (e.type) {
      case 'opened': {
        const requestId = `r${++seq}`;
        pending.set(requestId, e.doc.id);
        send({ type: 'open', requestId, name: e.doc.name, path: e.doc.path, dirty: e.doc.dirty, ...(e.doc.protection ? { locked: true } : {}), data: toBase64(e.doc.bytes) });
        break;
      }
      case 'changed': {
        const id = toRemote.get(e.doc.id);
        if (id) send({ type: 'update', id, label: e.label, data: toBase64(e.doc.bytes) });
        break;
      }
      case 'closed': {
        const id = toRemote.get(e.id);
        if (id) { send({ type: 'close', id }); toRemote.delete(e.id); toLocal.delete(id); }
        break;
      }
      case 'activated': {
        const id = toRemote.get(e.id);
        if (id) send({ type: 'activate', id });
        break;
      }
    }
  });
  let viewTimer: any;
  const prev = app.viewChanged;
  app.viewChanged = () => {
    prev();
    clearTimeout(viewTimer);
    viewTimer = setTimeout(sendView, 300);
  };
}

function sendView() {
  const d = activeDoc();
  if (!d || !connected) return;
  send({
    type: 'view', id: toRemote.get(d.id), page: app.page, pageCount: d.pageCount, tool: app.tool,
    selection: app.selection ? { page: app.selection.page, text: app.selection.text, rects: app.selection.rects } : undefined,
  });
}

function connect() {
  clearTimeout(retry);
  try {
    sock = new WebSocket(url());
  } catch {
    retry = setTimeout(connect, 4000);
    return;
  }
  trusted = false; myNonce = ''; theirNonce = ''; keyInUse = undefined;
  sock.onopen = () => {};
  sock.onclose = () => {
    trusted = false;
    for (const r of requests.values()) r.reject(new Error('connection to the MCP server closed'));
    requests.clear();
    if (connected) toast(t.bridgeOff);
    connected = false;
    if (!versions?.refused) { versions = undefined; onStatus(false); }
    retry = setTimeout(connect, wait);
    wait = 4000;
  };
  sock.onerror = () => sock?.close();
  sock.onmessage = (ev) => {
    let m: any;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    // in arrival order: documents must open in the server's order, updates must not overtake each other
    inbox = inbox.then(() => handle(m)).catch((e) => console.warn('bridge', e));
  };
}

/** The server did not show that it is this user's: nothing is exchanged; said once, tried again later. */
function refuse(m: any) {
  versions = { cmp: 1, server: m?.build, client: m?.client, refused: true };
  onStatus(false, versions);
  wait = 30000;
  sock?.close();
}

async function handle(m: any) {
  if (!trusted) {
    if (m.type === 'challenge' && typeof m.nonce === 'string' && !theirNonce) {
      keyInUse = await bridgeKey();
      if (!keyInUse || !crypto?.subtle) { wait = 15000; sock?.close(); return; } // no key here: not our server, or the editor was not opened by it
      theirNonce = m.nonce.slice(0, 200);
      const r = new Uint8Array(18);
      crypto.getRandomValues(r);
      myNonce = Array.from(r, (b) => b.toString(16).padStart(2, '0')).join('');
      send({ type: 'auth', nonce: myNonce, proof: await proof(keyInUse, 'editor', theirNonce, myNonce) }, true);
      return;
    }
    // a server from before the key (it greets at once), or one that cannot prove it holds the key
    if (m.type !== 'hello' || !keyInUse || typeof m.proof !== 'string' || m.proof !== await proof(keyInUse, 'server', myNonce, theirNonce)) {
      if (m.type === 'hello') refuse(m);
      return;
    }
    trusted = true;
  }
  switch (m.type) {
    case 'mcpclient': {
      // the AI app (Claude, Codex, Cursor…) introduced itself to the server after we connected
      if (versions) { versions = { ...versions, client: m.client }; onStatus(true, versions); }
      break;
    }
    case 'hello': {
      connected = true;
      serverActive = ws.list().length ? undefined : m.activeId;
      // a server without a build is from before builds were compared: older than this editor
      versions = { cmp: compareBuilds(BUILD, m.build), server: m.build, client: m.client };
      onStatus(true, versions);
      send({ type: 'client', build: BUILD });
      const remote = new Map<string, any>((m.docs ?? []).map((d: any) => [d.id, d]));
      // keep pairs that still exist on the server (it may have restarted)
      for (const [local, id] of [...toRemote]) {
        const r = remote.get(id);
        let l;
        try { l = ws.get(local); } catch { l = undefined; }
        if (!r || !l || r.name !== l.name) { toRemote.delete(local); toLocal.delete(id); }
      }
      // documents only open here go to the server
      for (const d of ws.list()) {
        if (toRemote.has(d.id)) continue;
        const requestId = `r${++seq}`;
        pending.set(requestId, d.id);
        send({ type: 'open', requestId, name: d.name, path: d.path, dirty: d.dirty, ...(d.protection ? { locked: true } : {}), data: toBase64(d.bytes) });
      }
      sendView();
      break;
    }
    case 'opened': {
      const local = pending.get(m.requestId);
      pending.delete(m.requestId);
      if (local) { toRemote.set(local, m.id); toLocal.set(m.id, local); }
      break;
    }
    case 'doc': {
      const bytes = fromBase64(m.data);
      const local = toLocal.get(m.id);
      if (local) {
        let d;
        try { d = ws.get(local); } catch { d = undefined; }
        if (d) {
          if (d.bytes.byteLength === bytes.byteLength && d.version > 0 && sameBytes(d.bytes, bytes)) break;
          await ws.commit(d, bytes, m.label ?? 'Claude', ORIGIN);
          if (m.path && !d.path) d.path = m.path; // where a document lies is the user's choice: an edit never moves it
          d.dirty = !!m.dirty;
          break;
        }
      }
      // a document the AI opened or created
      const d = await ws.add(bytes, m.name ?? 'document.pdf', { path: m.path, dirty: !!m.dirty, protection: m.locked === true ? {} : undefined, origin: ORIGIN, activate: m.label === 'opened' });
      toRemote.set(d.id, m.id);
      toLocal.set(m.id, d.id);
      if (m.label === 'opened' || m.id === serverActive) ws.activate(d.id, ORIGIN);
      break;
    }
    case 'closed': {
      const local = toLocal.get(m.id);
      if (local) {
        toLocal.delete(m.id);
        toRemote.delete(local);
        try { ws.close(local, ORIGIN); } catch { /* already closed */ }
      }
      break;
    }
    case 'activated': {
      const local = toLocal.get(m.id);
      if (local) try { ws.activate(local, ORIGIN); } catch { /* gone */ }
      break;
    }
    case 'saved': {
      const local = toLocal.get(m.id);
      if (!local) break;
      try {
        const d = ws.get(local);
        ws.markSaved(d, m.path, ORIGIN);
        if (m.origin !== 'ui') toast(`${t.saved}: ${m.path ?? d.name}`);
      } catch { /* gone */ }
      break;
    }
    case 'focus': {
      const local = toLocal.get(m.id);
      if (!local) break;
      if (ws.activeId !== local) ws.activate(local, ORIGIN);
      setTimeout(() => app.goto(m.page, m.rects, m.message), 250);
      break;
    }
    case 'validated': {
      const r = requests.get(m.requestId);
      requests.delete(m.requestId);
      r?.resolve(m.report);
      break;
    }
    case 'error': {
      const r = requests.get(m.requestId);
      if (r) { requests.delete(m.requestId); r.reject(new Error(m.message)); break; }
      toast(m.message, true);
      break;
    }
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < a.length; i += 97) if (a[i] !== b[i]) return false;
  return a[a.length - 1] === b[b.length - 1];
}
