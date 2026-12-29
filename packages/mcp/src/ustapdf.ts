#!/usr/bin/env node
/* UstaPDF on the command line: run tools and saved workflows without the editor or an AI. */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { callTool, parseWorkflowFile, resolveParams, runBatch, serializeWorkflows, substitute, toolJsonSchema, toolMap, tools, type ToolContext, type ToolResult } from '@ustapdf/core';
import { createNodeContext, surviveDamagedFiles, terminateOcr, workflowsPath } from './host.js';
import { endPrograms, sweepTemp } from './leftovers.js';
import { createFolderWatcher } from './watch.js';

surviveDamagedFiles();
process.on('exit', endPrograms);

const HELP = `UstaPDF command line

  ustapdf run <workflow> <files | folders | *.pdf …> [options]
        Apply a saved workflow to many PDFs (each on its own; originals are not changed).
        -o, --out <dir>        output folder (default: ustapdf-out next to the inputs)
        --zip <file.zip>       write all results into one ZIP instead
        --naming <pattern>     output name: {name} {n} {date} {workflow} (default {name}.pdf)
        --param key=value      workflow parameter (repeatable)
        --overwrite            replace existing output files
        --stop-on-error        stop at the first failing file

  ustapdf tool <tool> [input.pdf] [--arg value …] [--args '<json>'] [-o out.pdf | --in-place]
        Run one tool. With an input, the document is opened first; a changed document is
        written to -o (or back to the input with --in-place). Values are read as JSON when
        they parse (numbers, true/false, arrays), otherwise as text.

  ustapdf tools                      list the tools
  ustapdf help <tool>                arguments of a tool
  ustapdf workflows                  list saved workflows
  ustapdf workflows show <name>      print a workflow as JSON
  ustapdf workflows import <file>    add workflows from a JSON file (--overwrite replaces)
  ustapdf workflows export [file]    write all workflows as JSON (stdout without file)
  ustapdf workflows delete <name>

  ustapdf watch <folder> <workflow> [-o <dir>] [--naming …] [--param key=value]
        Process every PDF that lands in the folder; results go to -o (default ustapdf-out),
        originals move to processed/ (or failed/). Ctrl+C stops.

Workflows are shared with the UstaPDF desktop app and the MCP server: ${'$'}{workflowsPath()}
(USTAPDF_WORKFLOWS changes it). Exit code 1 when anything failed.
`;

/* ------------------------------------------------------------------ arguments */

interface Parsed { positional: string[]; flags: Map<string, string[]> }

const BOOL_FLAGS = new Set(['overwrite', 'stop-on-error', 'in-place', 'json', 'help']);
const SHORT: Record<string, string> = { o: 'out', h: 'help' };

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    const m = /^--?([\w-]+)(?:=(.*))?$/.exec(a);
    if (!m || /^-\d/.test(a)) { positional.push(a); continue; }
    const name = SHORT[m[1]] ?? m[1];
    let v = m[2];
    if (v === undefined) v = BOOL_FLAGS.has(name) || i + 1 >= argv.length || /^--[a-z]/i.test(argv[i + 1]) ? 'true' : argv[++i];
    flags.set(name, [...(flags.get(name) ?? []), v]);
  }
  return { positional, flags };
}
const flag = (p: Parsed, n: string) => p.flags.get(n)?.at(-1);
const on = (p: Parsed, n: string) => /^(true|1|yes)$/i.test(flag(p, n) ?? '');

/** "a=1" pairs → object, values read as JSON when they parse. */
function pairs(list: string[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of list ?? []) {
    const i = kv.indexOf('=');
    if (i < 1) throw new Error(`--param needs key=value, got "${kv}"`);
    out[kv.slice(0, i)] = value(kv.slice(i + 1));
  }
  return out;
}
function value(s: string): unknown {
  if (/^-?\d+(\.\d+)?$/.test(s) || /^(true|false|null)$/.test(s) || /^[[{"]/.test(s)) { try { return JSON.parse(s); } catch { /* text */ } }
  return s;
}

/** Expand folders and *.pdf patterns (Windows shells do not expand them). */
async function expandInputs(items: string[]): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders: string[] = [];
  for (const it of items) {
    if (/[*?]/.test(it)) {
      const dir = path.dirname(it), pat = path.basename(it);
      const rx = new RegExp(`^${pat.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, 'i');
      const names = await fsp.readdir(dir).catch(() => [] as string[]);
      files.push(...names.filter((n) => rx.test(n)).sort().map((n) => path.join(dir, n)));
      continue;
    }
    const st = await fsp.stat(it).catch(() => undefined);
    if (!st) throw new Error(`Not found: ${it}`);
    if (st.isDirectory()) folders.push(it); else files.push(it);
  }
  return { files, folders };
}

/* ------------------------------------------------------------------ output */

const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
const err = (s: string) => process.stderr.write(s.endsWith('\n') ? s : `${s}\n`);

function report(r: ToolResult, json: boolean) {
  if (json) out(JSON.stringify({ ok: !r.isError, text: r.text, data: r.data ?? null }, null, 2));
  else (r.isError ? err : out)(r.text);
}

/* ------------------------------------------------------------------ commands */

async function cmdRun(ctx: ToolContext, p: Parsed): Promise<boolean> {
  const [workflow, ...inputs] = p.positional;
  if (!workflow || !inputs.length) throw new Error('Usage: ustapdf run <workflow> <files | folders | *.pdf …>');
  const { files, folders } = await expandInputs(inputs);
  const outDir = flag(p, 'out');
  const params = pairs(p.flags.get('param'));
  const common = { workflow, params: Object.keys(params).length ? params : undefined, naming: flag(p, 'naming'), zip: flag(p, 'zip'), overwrite: on(p, 'overwrite') || undefined, stopOnError: on(p, 'stop-on-error') || undefined };
  let ok = true;
  // a folder's results go next to it unless -o; loose files together
  for (const folder of folders) {
    const r = await callTool('batch_process', { ...common, folder, outputDir: outDir }, ctx);
    report(r, on(p, 'json'));
    ok &&= !r.isError && !(r.data as any)?.failed;
  }
  if (files.length) {
    const r = await callTool('batch_process', { ...common, paths: files, outputDir: outDir ?? path.join(path.dirname(path.resolve(files[0])), 'ustapdf-out') }, ctx);
    report(r, on(p, 'json'));
    ok &&= !r.isError && !(r.data as any)?.failed;
  }
  if (!files.length && !folders.length) throw new Error('No input files matched');
  return ok;
}

async function cmdTool(ctx: ToolContext, p: Parsed): Promise<boolean> {
  const [name, input] = p.positional;
  const t = name ? toolMap.get(name) : undefined;
  if (!t) throw new Error(name ? `Unknown tool "${name}" (ustapdf tools lists them)` : 'Usage: ustapdf tool <tool> [input.pdf] [--arg value …]');
  const args: Record<string, unknown> = flag(p, 'args') ? JSON.parse(flag(p, 'args')!) : {};
  const reserved = new Set(['out', 'in-place', 'args', 'json']);
  const props: Record<string, any> = (toolJsonSchema(t) as any).properties ?? {};
  for (const [k, vs] of p.flags) {
    if (reserved.has(k)) continue;
    const key = k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const raw = vs.at(-1)!;
    // a text argument stays text ("--pages 2", "--text 2026"); everything else is read as JSON when it parses
    args[key] = props[key]?.type === 'string' ? raw : value(raw);
  }
  let before: { id: string; version: number } | undefined;
  if (input) {
    const o = await callTool('open_pdf', { path: input }, ctx);
    if (o.isError) { err(o.text); return false; }
    const d = ctx.ws.get();
    before = { id: d.id, version: d.version };
  }
  const r = await callTool(name, args, ctx);
  report(r, on(p, 'json'));
  if (r.isError) return false;
  if (r.images?.length && flag(p, 'out')) {
    const target = flag(p, 'out')!;
    for (const [i, im] of r.images.entries()) {
      const f = r.images.length === 1 ? target : target.replace(/(\.\w+)?$/, `-${i + 1}$1`);
      await fsp.writeFile(f, im.data);
      err(`→ ${path.resolve(f)}`);
    }
    return true;
  }
  if (!before && ctx.ws.list().length) {
    // the tool made a new document (create_pdf, text_to_pdf, merge_documents…)
    const target = flag(p, 'out');
    if (!target) { err('A new document was made but not written: add -o out.pdf'); return false; }
    const s = await callTool('save_pdf', { path: target, overwrite: true }, ctx);
    if (s.isError) { err(s.text); return false; }
    err(`→ ${path.resolve(target)}`);
    return true;
  }
  if (before) {
    const d = ctx.ws.list().find((x) => x.id === before!.id);
    const changed = !!d && d.version !== before.version;
    if (changed) {
      const target = on(p, 'in-place') ? input : flag(p, 'out');
      if (!target) { err('The document changed but was not written: add -o out.pdf or --in-place'); return false; }
      const s = await callTool('save_pdf', { doc: d!.id, path: target, overwrite: true }, ctx);
      if (s.isError) { err(s.text); return false; }
      err(`→ ${path.resolve(target)}`);
    }
  }
  return true;
}

function cmdTools() {
  const byCat = new Map<string, string[]>();
  for (const t of tools) byCat.set(t.category, [...(byCat.get(t.category) ?? []), `  ${t.name.padEnd(26)} ${t.title}`]);
  for (const [c, lines] of byCat) out(`${c}\n${lines.join('\n')}`);
}

function cmdHelpTool(name?: string) {
  const t = name ? toolMap.get(name) : undefined;
  if (!t) { out(HELP); return; }
  const s = toolJsonSchema(t) as any;
  const req = new Set<string>(s.required ?? []);
  out(`${t.name} — ${t.title}\n\n${t.description}\n\nArguments:`);
  for (const [k, v] of Object.entries<any>(s.properties ?? {})) {
    if (k === 'doc') continue;
    const type = v.enum ? v.enum.join('|') : v.type ?? (v.anyOf ? v.anyOf.map((x: any) => x.type ?? 'value').join('|') : 'value');
    out(`  --${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).padEnd(22)} ${String(type).padEnd(14)} ${req.has(k) ? '(required) ' : ''}${v.description ?? ''}`);
  }
}

async function cmdWorkflows(ctx: ToolContext, p: Parsed): Promise<boolean> {
  const [, sub, arg] = ['', ...p.positional];
  const store = ctx.workflows!;
  if (!sub || sub === 'list') { report(await callTool('list_workflows', {}, ctx), on(p, 'json')); return true; }
  if (sub === 'show') {
    const w = arg ? await store.get(arg) : undefined;
    if (!w) throw new Error(`No workflow named "${arg ?? ''}"`);
    out(JSON.stringify(w, null, 2));
    return true;
  }
  if (sub === 'export') {
    const text = serializeWorkflows(await store.list());
    if (arg) { await fsp.writeFile(arg, text); err(`→ ${path.resolve(arg)}`); } else out(text);
    return true;
  }
  if (sub === 'import') {
    if (!arg) throw new Error('Usage: ustapdf workflows import <file.json>');
    let ok = true;
    for (const w of parseWorkflowFile(await fsp.readFile(arg, 'utf8'))) {
      const r = await callTool('save_workflow', { name: w.name, description: w.description, params: w.params, steps: w.steps, overwrite: on(p, 'overwrite') || undefined }, ctx);
      report(r, false);
      ok &&= !r.isError;
    }
    return ok;
  }
  if (sub === 'delete') { const r = await callTool('delete_workflow', { name: arg ?? '' }, ctx); report(r, false); return !r.isError; }
  throw new Error(`Unknown workflows command "${sub}"`);
}

async function cmdWatch(ctx: ToolContext, p: Parsed): Promise<never> {
  const [folder, workflow] = p.positional;
  if (!folder || !workflow) throw new Error('Usage: ustapdf watch <folder> <workflow> [-o <dir>]');
  const st = await fsp.stat(folder).catch(() => undefined);
  if (!st?.isDirectory()) throw new Error(`Not a folder: ${folder}`);
  const w = await ctx.workflows!.get(workflow);
  if (!w) throw new Error(`No workflow named "${workflow}"`);
  const steps = substitute(w.steps, resolveParams(w, pairs(p.flags.get('param'))));
  const output = path.resolve(flag(p, 'out') ?? path.join(folder, 'ustapdf-out'));
  const watcher = createFolderWatcher({
    folder,
    async process(file) {
      const [r] = await runBatch(ctx, [{ name: path.basename(file), bytes: new Uint8Array(await fsp.readFile(file)), source: file }], { steps, label: `workflow "${w.name}"`, workflow: w.name, naming: flag(p, 'naming') });
      if (!r.ok) return { ok: false, error: r.error };
      await fsp.mkdir(output, { recursive: true });
      const ext = path.extname(r.name!), stem = path.basename(r.name!, ext);
      let target = path.join(output, r.name!);
      for (let k = 2; await fsp.access(target).then(() => true, () => false); k++) target = path.join(output, `${stem} (${k})${ext}`);
      await fsp.writeFile(target, r.bytes!);
      return { ok: true, output: target };
    },
    onEvent(e) {
      const t = new Date().toLocaleTimeString();
      if (e.type === 'done') out(`${t} ✓ ${path.basename(e.file!)} → ${e.output}`);
      else err(`${t} ✗ ${e.file ? `${path.basename(e.file)}: ` : ''}${e.error}`);
    },
  });
  watcher.start();
  err(`Watching ${watcher.folder} with "${w.name}" → ${output} (Ctrl+C stops)`);
  const stop = () => { watcher.stop(); void terminateOcr().finally(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return new Promise<never>(() => {});
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const p = parseArgs(rest);
  if (!cmd || cmd === '--help' || cmd === '-h') { out(HELP.replace('${workflowsPath()}', workflowsPath())); return true; }
  if (cmd === '--version' || cmd === '-v') { out(JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8')).version); return true; }
  if (cmd === 'tools') { cmdTools(); return true; }
  if (cmd === 'help') { cmdHelpTool(p.positional[0]); return true; }
  void sweepTemp();
  const ctx = await createNodeContext({ root: process.cwd(), origin: 'cli' });
  switch (cmd) {
    case 'run': return cmdRun(ctx, p);
    case 'tool': return cmdTool(ctx, p);
    case 'workflows': case 'workflow': return cmdWorkflows(ctx, p);
    case 'watch': return cmdWatch(ctx, p);
    default:
      // "ustapdf <tool> …" as a shortcut for "ustapdf tool <tool> …"
      if (toolMap.has(cmd)) return cmdTool(ctx, parseArgs([cmd, ...rest]));
      throw new Error(`Unknown command "${cmd}" (ustapdf --help)`);
  }
}

main().then(async (ok) => {
  await terminateOcr().catch(() => {});
  process.exit(ok ? 0 : 1);
}, async (e) => {
  err(`ustapdf: ${e?.message ?? e}`);
  await terminateOcr().catch(() => {});
  process.exit(1);
});
