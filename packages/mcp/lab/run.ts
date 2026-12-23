/*
 * The document lab: makes documents whose right answer is known, runs UstaPDF on them and prints
 * what came out right. docs/LAB.md explains it.
 *
 *   npm run lab                      every document (about 200; a few minutes)
 *   npm run lab -- --quick           the part that runs on every change (no OCR, no 400+ page documents)
 *   npm run lab -- --only table,order
 *   npm run lab -- --id scan-pale    documents whose id contains this
 *   npm run lab -- --update-baseline write the scores as the new baseline
 *   npm run lab -- --real <folder>   your own PDFs: checks that need no written answer (see real.ts)
 *   npm run lab -- --doclaynet <folder>   pages of the DocLayNet set, labelled by people
 *
 * The run fails (exit 1) when a document scores lower than in lab/baseline.json: a change made
 * something worse. Documents that fail are kept in lab/out/failed with their written answer.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD, ToolContext } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';
import { Kind, LabDoc, Rng, plan, seedOf } from './gen.js';
import { Score, scoreDoc } from './score.js';
import { realDocs, docLayNet } from './real.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'out');
const baselineFile = path.join(here, 'baseline.json');
const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const value = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };

interface Row { id: string; kind: Kind; note: string; score: number; parts: Record<string, number>; detail: string; known?: string; seconds: number }
type Baseline = Record<string, { score: number; parts: Record<string, number> }>;

const pct = (n: number) => `${(Math.floor(n * 1000) / 10).toFixed(1)}%`;

async function main() {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(path.join(out, 'work'), { recursive: true });
  process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
  const ctx: ToolContext = await createNodeContext({ root: path.join(out, 'work'), origin: 'lab' });
  const lines: string[] = [];
  let failed = false;

  if (value('real')) lines.push(await realDocs(ctx, path.resolve(value('real')!), out));
  else if (value('doclaynet')) lines.push(await docLayNet(ctx, path.resolve(value('doclaynet')!), Number(value('pages') ?? 0), path.join(out, 'doclaynet.json')));
  else {
    const only = value('only')?.split(','), id = value('id');
    const todo = plan().filter((d) => (!flag('quick') || !d.slow) && (!only || only.includes(d.kind)) && (!id || d.id.includes(id)));
    const rows: Row[] = [];
    await fs.mkdir(path.join(out, 'failed'), { recursive: true });
    for (const d of todo) {
      const t0 = performance.now();
      let doc: LabDoc | undefined, s: Score;
      try {
        doc = await d.make(ctx, new Rng(seedOf(d.id)));
        s = await scoreDoc(ctx, doc, path.join(out, 'work'));
      } catch (e: any) { s = { score: 0, parts: { error: 0 }, detail: `could not be made: ${e?.message ?? e}` }; }
      rows.push({ id: d.id, kind: d.kind, note: doc?.note ?? '', ...s, known: doc?.known, seconds: (performance.now() - t0) / 1000 });
      if (s.score < 1 && doc) {
        await fs.writeFile(path.join(out, 'failed', `${d.id}.pdf`), doc.bytes);
        await fs.writeFile(path.join(out, 'failed', `${d.id}.json`), JSON.stringify({ id: d.id, note: doc.note, score: s, truth: doc.truth }, null, 1));
      }
      await fs.rm(path.join(out, 'work'), { recursive: true, force: true });
      await fs.mkdir(path.join(out, 'work'), { recursive: true });
      console.error(`${s.score === 1 ? 'ok  ' : doc?.known ? 'KNOWN' : 'FAIL'} ${d.id} ${pct(s.score)}${s.detail ? ` — ${s.detail}` : ''}`);
    }

    // the table: one line per kind
    const kinds = [...new Set(rows.map((r) => r.kind))];
    lines.push(`UstaPDF ${BUILD.version}${BUILD.commit ? ` (${BUILD.commit})` : ''} · ${rows.length} documents${flag('quick') ? ' (quick run)' : ''} · ${Math.round(rows.reduce((a, r) => a + r.seconds, 0))} s\n`);
    lines.push('| Question | Documents | Right | Mean score | Known limits | Lowest |', '|---|---:|---:|---:|---:|---|');
    const QUESTION: Record<Kind, string> = { scan: 'Scanned pages found', order: 'Reading order and headings', table: 'Tables', text: 'Text read and searched', edit: 'Edits change only their place', rotated: 'Turned pages and text', form: 'Boxes of printed forms', ocr: 'Words recognised (OCR)', face: 'Type of scanned text (editable OCR)' };
    for (const k of kinds) {
      const rs = rows.filter((r) => r.kind === k), low = [...rs].sort((a, b) => a.score - b.score)[0];
      lines.push(`| ${QUESTION[k]} | ${rs.length} | ${rs.filter((r) => r.score === 1).length} | ${pct(rs.reduce((a, r) => a + r.score, 0) / rs.length)} | ${rs.filter((r) => r.known && r.score < 1).length} | ${low.score < 1 ? `${low.id} (${pct(low.score)})` : ''} |`);
    }
    const wrong = rows.filter((r) => r.score < 1);
    if (wrong.length) {
      lines.push('', `### Not right (${wrong.length})`, '');
      for (const r of wrong) lines.push(`- \`${r.id}\` ${pct(r.score)} · ${r.note}${r.known ? ` · known limit: ${r.known}` : ''}${r.detail ? ` · ${r.detail}` : ''}`);
    }

    // against the baseline
    const now: Baseline = Object.fromEntries(rows.map((r) => [r.id, { score: r.score, parts: r.parts }]));
    let base: Baseline = {};
    try { base = JSON.parse(await fs.readFile(baselineFile, 'utf8')); } catch { /* no baseline yet */ }
    const worse = rows.filter((r) => base[r.id] && r.score < base[r.id].score - 0.0005);
    const better = rows.filter((r) => base[r.id] && r.score > base[r.id].score + 0.0005);
    const fresh = rows.filter((r) => !base[r.id]);
    if (flag('update-baseline')) {
      // a partial run replaces only what it ran
      await fs.writeFile(baselineFile, `${JSON.stringify(Object.fromEntries(Object.entries({ ...base, ...now }).sort(([a], [b]) => a.localeCompare(b))), null, 1)}\n`);
      lines.push('', `Baseline written: ${Object.keys(now).length} document(s).`);
    } else {
      lines.push('', '### Against the baseline', '');
      lines.push(worse.length ? `**${worse.length} document(s) score lower than before:**` : 'No document scores lower than before.');
      for (const r of worse) lines.push(`- \`${r.id}\` ${pct(base[r.id].score)} → ${pct(r.score)}${r.detail ? ` · ${r.detail}` : ''}`);
      if (better.length) lines.push('', `${better.length} document(s) score higher than before (run with --update-baseline to keep it): ${better.map((r) => `\`${r.id}\``).join(', ')}`);
      if (fresh.length) lines.push('', `${fresh.length} document(s) are not in the baseline yet.`);
      failed = worse.length > 0;
    }
    await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(rows, null, 1));
  }
  const report = lines.join('\n');
  await fs.writeFile(path.join(out, 'report.md'), `${report}\n`);
  console.log(report);
  await terminateOcr?.();
  await fs.rm(path.join(out, 'work'), { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
