#!/usr/bin/env node
// Checks the editor translations (apps/editor/src/locales/*.json) against English:
// missing and unknown keys, {placeholders} that differ, and tool names that do not exist.
// Missing keys are only reported (they fall back to English); the rest fails (exit 1).
//   node scripts/i18n-check.mjs [lang]
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const dir = path.resolve(import.meta.dirname, '../apps/editor/src/locales');
const load = (f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
const en = load('en.json');
let toolNames;
try { toolNames = new Set(createRequire(import.meta.url)('../packages/core/dist/index.js').tools.map((t) => t.name)); } catch { /* core not built */ }
const ph = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
let bad = 0;
for (const f of readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'en.json' && (!process.argv[2] || f === `${process.argv[2]}.json`))) {
  const l = load(f);
  const out = [];
  if (!l.meta?.name) { out.push('meta.name is missing'); bad++; }
  if (l.meta?.dir && !['ltr', 'rtl'].includes(l.meta.dir)) { out.push(`meta.dir must be "ltr" or "rtl"`); bad++; }
  const missing = Object.keys(en.ui).filter((k) => !(k in (l.ui ?? {})));
  for (const k of Object.keys(l.ui ?? {})) {
    if (!(k in en.ui)) { out.push(`unknown key ui.${k}`); bad++; }
    else if (ph(l.ui[k]) !== ph(en.ui[k])) { out.push(`ui.${k}: placeholders {${ph(l.ui[k])}} should be {${ph(en.ui[k])}}`); bad++; }
  }
  for (const k of Object.keys(l.categories ?? {})) if (!(k in en.categories)) { out.push(`unknown category ${k}`); bad++; }
  if (toolNames) for (const k of Object.keys(l.tools ?? {})) if (!toolNames.has(k)) { out.push(`unknown tool ${k}`); bad++; }
  const done = Object.keys(en.ui).length - missing.length;
  console.log(`${f}: ${done}/${Object.keys(en.ui).length} strings${toolNames ? `, ${Object.keys(l.tools ?? {}).length}/${toolNames.size} tool titles` : ''}`);
  if (missing.length) console.log(`  missing (English is shown): ${missing.join(', ')}`);
  for (const o of out) console.log(`  ✗ ${o}`);
}
if (bad) { console.error(`${bad} problem(s)`); process.exit(1); }
