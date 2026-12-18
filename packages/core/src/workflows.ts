/* Saved workflows: named, reusable step lists (the same steps run_pipeline takes) with parameters. */
import { PdfToolError } from './util.js';

export interface WorkflowStep { tool: string; args?: Record<string, unknown> }
export interface WorkflowParam { name: string; description?: string; default?: unknown; required?: boolean }

export interface Workflow {
  name: string;
  description?: string;
  /** values used in step arguments as {{name}} */
  params?: WorkflowParam[];
  steps: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
}

/** Where saved workflows live: a JSON file on the desktop, localStorage in the browser. */
export interface WorkflowStore {
  list(): Promise<Workflow[]>;
  get(name: string): Promise<Workflow | undefined>;
  /** insert or replace (matched by name, case-insensitively) */
  put(w: Workflow): Promise<void>;
  remove(name: string): Promise<boolean>;
}

export interface WorkflowFile { version: 1; workflows: Workflow[] }

const key = (name: string) => name.trim().toLocaleLowerCase('tr');

/** Parse a workflows file, keeping only well-formed entries (a hand-edited file must not break the app). */
export function parseWorkflowFile(text: string | undefined | null): Workflow[] {
  if (!text?.trim()) return [];
  let data: any;
  try { data = JSON.parse(text); } catch { throw new PdfToolError('The workflows file is not valid JSON'); }
  const arr = Array.isArray(data) ? data : data?.workflows;
  if (!Array.isArray(arr)) return [];
  return arr.filter((w: any) => w && typeof w.name === 'string' && Array.isArray(w.steps) && w.steps.every((s: any) => s && typeof s.tool === 'string'));
}

export function serializeWorkflows(list: Workflow[]): string {
  const file: WorkflowFile = { version: 1, workflows: [...list].sort((a, b) => a.name.localeCompare(b.name, 'tr')) };
  return JSON.stringify(file, null, 2) + '\n';
}

/**
 * A store on top of "read the whole file" / "write the whole file". Every operation re-reads,
 * so the editor and the MCP server can share one file without overwriting each other's changes.
 */
export function textWorkflowStore(io: { read(): Promise<string | undefined | null>; write(text: string): Promise<void> }): WorkflowStore {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const load = async () => parseWorkflowFile(await io.read());
  return {
    list: () => serial(load),
    get: (name) => serial(async () => (await load()).find((w) => key(w.name) === key(name))),
    put: (w) => serial(async () => {
      const all = (await load()).filter((x) => key(x.name) !== key(w.name));
      await io.write(serializeWorkflows([...all, w]));
    }),
    remove: (name) => serial(async () => {
      const all = await load();
      const rest = all.filter((x) => key(x.name) !== key(name));
      if (rest.length === all.length) return false;
      await io.write(serializeWorkflows(rest));
      return true;
    }),
  };
}

export function memoryWorkflowStore(initial: Workflow[] = []): WorkflowStore {
  let text = serializeWorkflows(initial);
  return textWorkflowStore({ read: async () => text, write: async (t) => { text = t; } });
}

/* ------------------------------------------------------------------ parameters */

const PLACEHOLDER = /\{\{\s*([\p{L}\p{N}_-]+)\s*\}\}/gu;

/** Names of the {{placeholders}} used anywhere in the step arguments. */
export function placeholdersOf(steps: WorkflowStep[]): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') for (const m of v.matchAll(PLACEHOLDER)) out.add(m[1]);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  steps.forEach((s) => walk(s.args));
  return out;
}

/**
 * Replace {{name}} in step arguments. A string that is only a placeholder takes the value as is
 * (so numbers, booleans and arrays keep their type); inside longer text it is written as text.
 */
export function substitute(steps: WorkflowStep[], values: Record<string, unknown>): WorkflowStep[] {
  const fill = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const whole = /^\{\{\s*([\p{L}\p{N}_-]+)\s*\}\}$/u.exec(v);
      if (whole) return values[whole[1]];
      return v.replace(PLACEHOLDER, (_, n: string) => (values[n] === undefined ? '' : typeof values[n] === 'string' ? (values[n] as string) : JSON.stringify(values[n])));
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]).filter(([, x]) => x !== undefined));
    return v;
  };
  return steps.map((s) => ({ tool: s.tool, args: s.args ? (fill(s.args) as Record<string, unknown>) : undefined }));
}

/** Parameter values for a run: given values, then defaults; missing required ones are an error. */
export function resolveParams(w: Workflow, given: Record<string, unknown> = {}): Record<string, unknown> {
  const declared = new Map((w.params ?? []).map((p) => [p.name, p]));
  const unknown = Object.keys(given).filter((k) => !declared.has(k));
  if (unknown.length) throw new PdfToolError(`Unknown parameter(s) for "${w.name}": ${unknown.join(', ')}. Parameters: ${[...declared.keys()].join(', ') || 'none'}`);
  const out: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const p of declared.values()) {
    const v = given[p.name] !== undefined && given[p.name] !== '' ? given[p.name] : p.default;
    if (v === undefined) { if (p.required !== false) missing.push(p.name); } else out[p.name] = v;
  }
  if (missing.length) throw new PdfToolError(`Workflow "${w.name}" needs: ${missing.map((n) => `${n}${declared.get(n)?.description ? ` (${declared.get(n)!.description})` : ''}`).join(', ')}`);
  return out;
}

/** Name check shared by every host. */
export function checkWorkflowName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!n) throw new PdfToolError('Give the workflow a name');
  if (n.length > 80) throw new PdfToolError('Workflow names are at most 80 characters');
  return n;
}
