/*
 * API keys for the HTTP endpoints (#29): REST API and MCP over HTTP.
 * Keys are stored hashed (SHA-256) in a JSON file; each may have a tool allow-list and a
 * per-minute rate limit. USTAPDF_API_KEYS (comma list of raw keys) works too, for containers.
 */
import type http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fsp, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface StoredKey { name: string; hash: string; tools?: string[]; perMinute?: number; created: string }
export interface AuthResult { ok: boolean; status: number; error?: string; name?: string; allows: (tool: string) => boolean; /** the key is limited to some tools */ limited?: boolean }
export interface ApiAuth { enabled: boolean; check(req: http.IncomingMessage): AuthResult }

export const keysFile = () => process.env.USTAPDF_API_KEYS_FILE || path.join(process.env.USTAPDF_CACHE || path.join(os.homedir(), '.ustapdf'), 'api-keys.json');
const sha = (k: string) => createHash('sha256').update(k).digest('hex');

export function loadKeys(): StoredKey[] {
  const keys: StoredKey[] = [];
  try { keys.push(...(JSON.parse(readFileSync(keysFile(), 'utf8')).keys ?? [])); } catch { /* no file */ }
  for (const [i, k] of (process.env.USTAPDF_API_KEYS ?? '').split(',').map((x) => x.trim()).filter(Boolean).entries()) keys.push({ name: `env-${i + 1}`, hash: sha(k), created: '' });
  return keys;
}

export function createAuth(given?: StoredKey[]): ApiAuth {
  let keys = given ?? loadKeys();
  const windows = new Map<string, { start: number; n: number }>();
  const all = () => true;
  const enabled = keys.length > 0;
  // a key revoked or added while the server runs counts at once: the file is looked at again when it changes
  const stamp = () => { try { return statSync(keysFile()).mtimeMs; } catch { return 0; } };
  let seen = stamp(), looked = Date.now();
  const refresh = () => {
    if (given || Date.now() - looked < 2000) return;
    looked = Date.now();
    const now = stamp();
    if (now !== seen) { seen = now; keys = loadKeys(); }
  };
  return {
    enabled,
    check(req) {
      if (!enabled) return { ok: true, status: 200, allows: all };
      refresh();
      const h = req.headers;
      const given = (typeof h.authorization === 'string' && /^Bearer\s+(.+)$/i.exec(h.authorization)?.[1]) || (typeof h['x-api-key'] === 'string' ? h['x-api-key'] : '');
      if (!given) return { ok: false, status: 401, error: 'API key required: Authorization: Bearer <key>', allows: () => false };
      const hv = Buffer.from(sha(given.trim()), 'hex');
      const key = keys.find((k) => { const b = Buffer.from(k.hash, 'hex'); return b.length === hv.length && timingSafeEqual(b, hv); });
      if (!key) return { ok: false, status: 401, error: 'Unknown API key', allows: () => false };
      if (key.perMinute) {
        const w = windows.get(key.hash);
        const now = Date.now();
        if (!w || now - w.start >= 60_000) windows.set(key.hash, { start: now, n: 1 });
        else if (++w.n > key.perMinute) return { ok: false, status: 429, error: `Rate limit: ${key.perMinute} requests per minute for key "${key.name}"`, name: key.name, allows: () => false };
      }
      const set = key.tools?.length ? new Set(key.tools) : undefined;
      return { ok: true, status: 200, name: key.name, allows: (t) => !set || set.has(t), limited: !!set };
    },
  };
}

/** Create a key: the raw key is returned once, only its hash is stored. */
export async function addKey(name: string, o: { tools?: string[]; perMinute?: number } = {}): Promise<string> {
  const file = keysFile();
  const stored: StoredKey[] = await fsp.readFile(file, 'utf8').then((t) => JSON.parse(t).keys ?? [], () => []);
  if (stored.some((k) => k.name === name)) throw new Error(`A key named "${name}" exists; revoke it first`);
  const key = `upk_${randomBytes(24).toString('base64url')}`;
  stored.push({ name, hash: sha(key), tools: o.tools, perMinute: o.perMinute, created: new Date().toISOString() });
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify({ version: 1, keys: stored }, null, 2), { mode: 0o600 });
  return key;
}

export async function revokeKey(name: string): Promise<boolean> {
  const file = keysFile();
  const stored: StoredKey[] = await fsp.readFile(file, 'utf8').then((t) => JSON.parse(t).keys ?? [], () => []);
  const kept = stored.filter((k) => k.name !== name);
  if (kept.length === stored.length) return false;
  await fsp.writeFile(file, JSON.stringify({ version: 1, keys: kept }, null, 2), { mode: 0o600 });
  return true;
}
