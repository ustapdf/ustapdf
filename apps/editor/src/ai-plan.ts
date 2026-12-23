/*
 * The assistant says what it is going to do before it does it.
 *
 * With "plan first" on, the model has one more tool, propose_plan: the steps it intends, in order. The editor
 * shows them, marks the ones that cannot be taken back, and asks. Until the user has said yes, no tool that
 * changes anything runs, whatever the model does: the editor refuses it here, and after a yes only the tools
 * that were in the plan run. Looking (reading, rendering, searching) is free, so that the plan can be exact.
 */
import { toolMap } from '@ustapdf/core';
import type { ToolSpec } from './ai-chat';

export const PLAN_TOOL = 'propose_plan';

export const PLAN_SPEC: ToolSpec = {
  name: PLAN_TOOL,
  description: 'Show the user what you are going to do and ask for their approval. Call it once, before the first tool that changes, saves, exports or converts anything, with every such step in the order you will take them. Tools that only read need no plan. The answer says whether the user approved; a tool that is not in an approved plan is refused.',
  schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One sentence in the user\'s language: what will be different afterwards' },
      steps: {
        type: 'array', minItems: 1,
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'The name of the tool this step calls (the tools inside a run_pipeline are listed one by one)' },
            what: { type: 'string', description: 'One short sentence in the user\'s language: what this step does, to which pages or which part' },
          },
          required: ['tool', 'what'],
        },
      },
    },
    required: ['steps'],
  },
};

export const PLAN_PROMPT = `
- Plan first: before the first tool that changes, saves, exports or converts anything, call propose_plan once with every such step you intend, in order. Look first (reading tools need no plan) so that the plan is exact: the right pages, the right places. Do not ask "shall I?" in words; the editor shows the plan and asks. If the user declines, change nothing and ask briefly what they want instead. A changing tool that is not in the approved plan is refused: if you need another step, propose a new plan.`;

/** Tools that change nothing a user would have to agree to: looking, and moving in the history of what was done. */
const FREE = new Set(['select_document', 'suggest_file_name', 'undo', 'redo', 'show_page', PLAN_TOOL]);

/** Does this tool need the user's yes? Everything that is not marked read-only. */
export const changes = (name: string): boolean => {
  const t = toolMap.get(name);
  return !!t && !t.annotations?.readOnly && !FREE.has(name);
};

export interface PlanStep { tool: string; what: string; /** cannot be undone once the document is saved */ irreversible: boolean; /** writes a file */ writes: boolean }

/** The plan as the model gave it, checked: every step names a tool that exists and changes something. */
export function readPlan(input: unknown): { steps: PlanStep[]; summary: string } | { error: string } {
  const a = input as { summary?: unknown; steps?: unknown };
  if (!Array.isArray(a?.steps) || !a.steps.length) return { error: 'A plan needs steps: [{ tool, what }], one for every changing tool you will call.' };
  const steps: PlanStep[] = [];
  for (const s of a.steps as { tool?: unknown; what?: unknown }[]) {
    const name = String(s?.tool ?? '');
    const t = toolMap.get(name);
    if (!t) return { error: `There is no tool "${name}". Name each step's tool exactly.` };
    if (name === 'run_pipeline') return { error: 'List the tools inside the run_pipeline one by one; run_pipeline itself is not a step.' };
    if (!changes(name)) continue; // reading needs no approval and is not shown
    steps.push({ tool: name, what: String(s.what ?? '').trim().slice(0, 300), irreversible: /IRREVERSIBLE/.test(t.description), writes: !!t.output || name === 'save_pdf' || name === 'batch_process' });
  }
  if (!steps.length) return { error: 'None of these steps changes anything: tools that only read need no plan. Call them directly.' };
  return { steps, summary: String(a.summary ?? '').trim().slice(0, 400) };
}

/** Why this call may not run now, if it may not: it changes something and the user has not approved it. */
export function refusal(name: string, input: unknown, approved: ReadonlySet<string> | undefined): string | undefined {
  const inner = name === 'run_pipeline' ? ((input as { steps?: { tool?: unknown }[] })?.steps ?? []).map((s) => String(s?.tool ?? '')) : [name];
  const missing = [...new Set(inner.filter((n) => changes(n) && !approved?.has(n)))];
  if (!missing.length) return undefined;
  return approved
    ? `Not done: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the plan the user approved. Call ${PLAN_TOOL} again with the steps you still need.`
    : `Not done: ${missing.join(', ')} would change something and the user has not seen a plan yet. Call ${PLAN_TOOL} with every step you intend, then go on when it is approved.`;
}
