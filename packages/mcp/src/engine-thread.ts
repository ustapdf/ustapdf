/* The thread that reads and draws pages (see engine.ts). It answers one question at a time, in the order asked. */
import { parentPort } from 'node:worker_threads';
import { type Answer, type Ask, pageEngine } from './engine.js';

// pdf.js leaves some failures with damaged files unanswered: the call that met one reports its own error
process.on('unhandledRejection', (e: any) => console.error(`UstaPDF: ${String(e?.name ?? 'Error').slice(0, 60)}: ${String(e?.message ?? e).slice(0, 300)}`));

/** As many documents as the engine keeps open. */
const KEEP_DOCS = 6, KEEP_BYTES = 256 * 1024 * 1024;
const docs = new Map<number, Uint8Array>();
const engine = pageEngine();
// (one that cannot be loaded says why in its first answer)
const ready = () => parentPort!.postMessage({ id: 0 } satisfies Answer);
engine.then(ready, ready);

parentPort!.on('message', async (q: Ask) => {
  const answer = (a: Omit<Answer, 'id'>, move: ArrayBuffer[] = []) => parentPort!.postMessage({ id: q.id, ...a }, move);
  const bytes = q.bytes ?? docs.get(q.doc);
  if (!bytes) return answer({ missing: true });
  docs.delete(q.doc);
  docs.set(q.doc, bytes);
  let size = 0;
  for (const b of docs.values()) size += b.length;
  for (const [n, b] of docs) {
    if (docs.size === 1 || (docs.size <= KEEP_DOCS && size <= KEEP_BYTES)) break;
    docs.delete(n);
    size -= b.length;
  }
  try {
    const value: any = await ((await engine)[q.job] as any)(bytes, ...q.args);
    // pixels are handed over, not copied, unless they lie in the canvas's own memory
    const own = value?.data?.buffer;
    try { answer({ value }, own instanceof ArrayBuffer && own.byteLength === value.data.byteLength ? [own] : []); } catch { answer({ value }); }
  } catch (e: any) {
    const more = Object.fromEntries(Object.entries(e ?? {}).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)));
    answer({ error: { name: String(e?.name ?? 'Error'), message: String(e?.message ?? e), more } });
  }
});
