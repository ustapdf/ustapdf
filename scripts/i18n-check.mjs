#!/usr/bin/env node
// Checks the editor translations (apps/editor/src/locales/*.json) against English:
// missing and unknown keys, {placeholders} that differ, tool names that do not exist and
// parameter descriptions that no tool has any more.
// Missing keys are only reported (they fall back to English); the rest fails (exit 1).
//   node scripts/i18n-check.mjs [lang]
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const dir = path.resolve(import.meta.dirname, '../apps/editor/src/locales');
const load = (f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
const en = load('en.json');
let toolNames, paramTexts, paramNames;
try {
  const core = createRequire(import.meta.url)('../packages/core/dist/index.js');
  toolNames = new Set(core.tools.map((t) => t.name));
  const props = core.tools.map((t) => core.toolJsonSchema(t).properties ?? {});
  paramTexts = new Set(props.flatMap((p) => Object.values(p).map((v) => v.description).filter(Boolean)));
  paramNames = new Set(props.flatMap((p) => Object.keys(p)));
} catch { /* core not built */ }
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
  if (toolNames) for (const k of [...Object.keys(l.tools ?? {}), ...Object.keys(l.toolDescriptions ?? {})]) if (!toolNames.has(k)) { out.push(`unknown tool ${k}`); bad++; }
  // a stale parameter text is only reported: the tool's English text is shown instead
  const staleParams = paramTexts ? Object.keys(l.params ?? {}).filter((k) => !paramTexts.has(k)) : [];
  if (paramNames) for (const k of Object.keys(l.paramNames ?? {})) if (!paramNames.has(k)) { out.push(`unknown parameter ${k} in paramNames`); bad++; }
  const done = Object.keys(en.ui).length - missing.length;
  console.log(`${f}: ${done}/${Object.keys(en.ui).length} strings${toolNames ? `, ${Object.keys(l.tools ?? {}).length}/${toolNames.size} tool titles, ${Object.keys(l.toolDescriptions ?? {}).length}/${toolNames.size} tool descriptions, ${Object.keys(l.params ?? {}).length - staleParams.length}/${paramTexts.size} parameter descriptions, ${Object.keys(l.paramNames ?? {}).length}/${paramNames.size} field labels` : ''}`);
  if (staleParams.length) console.log(`  no tool has these parameter texts any more: ${staleParams.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  if (missing.length) console.log(`  missing (English is shown): ${missing.join(', ')}`);
  for (const o of out) console.log(`  ✗ ${o}`);
}
if (bad) { console.error(`${bad} problem(s)`); process.exit(1); }
