/* Workflow recorder: while on, every tool call that changes the active document becomes a step. */
import type { ToolResult, WorkflowStep } from '@ustapdf/core';
import { activeDoc } from './app';

/** Steps that make no sense to replay on another document. */
const SKIP = new Set(['run_pipeline', 'run_workflow', 'save_workflow', 'delete_workflow', 'list_workflows', 'undo', 'redo', 'save_pdf']);

let steps: WorkflowStep[] | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export const recorder = {
  get on() { return steps !== null; },
  get steps(): WorkflowStep[] { return steps ? [...steps] : []; },
  start() { steps = []; notify(); },
  /** stop and return what was recorded */
  stop(): WorkflowStep[] { const s = steps ?? []; steps = null; notify(); return s; },
  /** the user undid the last change: drop its step */
  undo() { if (steps?.length) { steps.pop(); notify(); } },
  onChange(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
};

/**
 * Run a tool call and, when recording, keep it as a step if it changed the document that was
 * active before the call (tools that open or create another document are not steps).
 */
export async function recorded(name: string, args: Record<string, unknown>, call: () => Promise<ToolResult>): Promise<ToolResult> {
  if (!steps || SKIP.has(name)) return call();
  const before = activeDoc();
  const v0 = before?.version;
  const r = await call();
  const after = before ? activeDoc() : undefined;
  if (steps && !r.isError && before && after?.id === before.id && after.version !== v0) {
    // a password typed for one document does not belong in a saved workflow (a file other programs read)
    const { doc: _doc, ...all } = args;
    const rest = Object.fromEntries(Object.entries(all).filter(([k]) => !/password|passphrase/i.test(k)));
    steps.push(Object.keys(rest).length ? { tool: name, args: rest } : { tool: name });
    notify();
  }
  return r;
}
