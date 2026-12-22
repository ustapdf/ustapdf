/*
 * What the AI assistant needs from a provider, and the two OpenAI-style adapters:
 *  - ResponsesChat: OpenAI (its current models only call tools through the Responses API)
 *  - CompletionsChat: Chat Completions, for Gemini's OpenAI endpoint and any compatible server
 * Each chat keeps the conversation in its provider's own format. No DOM here: test/ai.ts runs this in Node.
 */
import { toBase64, type ToolResult } from '@ustapdf/core';

export interface ToolSpec { name: string; description: string; schema: Record<string, unknown> }
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** the arguments were not a JSON object: the call must not run */
  invalid?: string;
}
export interface TurnOptions {
  model: string;
  effort?: string;
  system: string;
  tools: ToolSpec[];
  signal: AbortSignal;
  onText(delta: string): void;
}
/** tools: run the calls and give their results; again: ask for another turn; the rest ends the reply */
export interface Turn { stop: 'tools' | 'again' | 'done' | 'length' | 'refusal'; calls: ToolCall[] }
export interface AiChat {
  user(text: string): void;
  turn(o: TurnOptions): Promise<Turn>;
  results(r: { call: ToolCall; result: ToolResult }[]): void;
  /** make the conversation valid again after an interruption or an error */
  repair(): void;
}

export class AiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/* ------------------------------------------------------------------ schemas */

const DROP = new Set(['$schema', 'propertyNames', 'additionalItems', 'pattern', 'format', 'default']);
/**
 * A tool schema in the plain subset the providers share. What is lost (tuple positions, exclusive limits,
 * patterns) only guided the model: callTool still checks the arguments against the full schema.
 */
export function plainSchema(s: any): any {
  if (Array.isArray(s)) return s.map(plainSchema);
  if (!s || typeof s !== 'object') return s;
  const out: any = {};
  for (const [k, v] of Object.entries<any>(s)) {
    if (DROP.has(k)) continue;
    if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([n, p]) => [n, plainSchema(p)]));
    else if (k === 'enum' || k === 'required') out[k] = v;
    else if (k === 'const') { out.enum = [v]; out.type ??= typeof v; }
    else if (k === 'exclusiveMinimum') out.minimum = v;
    else if (k === 'exclusiveMaximum') out.maximum = v;
    else if (k === 'items' && Array.isArray(v)) {
      const kinds = [...new Map(v.map((x) => [JSON.stringify(plainSchema(x)), plainSchema(x)])).values()];
      out.items = kinds.length === 1 ? kinds[0] : { anyOf: kinds };
    } else out[k] = plainSchema(v);
  }
  return out;
}

function parseCall(id: string, name: string, args: string): ToolCall {
  try {
    const input = args.trim() ? JSON.parse(args) : {};
    if (input && typeof input === 'object' && !Array.isArray(input)) return { id, name, input };
  } catch { /* below */ }
  return { id, name, input: {}, invalid: 'The arguments were not a valid JSON object. Call the tool again with valid JSON.' };
}

const resultText = (r: ToolResult) => (r.isError ? 'Error: ' : '') + (r.text || (r.isError ? 'failed' : 'OK'));
const dataUrl = (img: { mimeType: string; data: Uint8Array }) => `data:${img.mimeType};base64,${toBase64(img.data)}`;

/* ------------------------------------------------------------------ transport */

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

/** POST and read the server-sent events; busy servers are tried again twice before anything was received. */
async function* events(url: string, key: string, body: unknown, signal: AbortSignal): AsyncGenerator<any> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) break;
    const text = await res.text();
    let err: any;
    try { const j = JSON.parse(text); err = (Array.isArray(j) ? j[0] : j)?.error; } catch { /* not JSON */ }
    const again = [429, 500, 502, 503, 504].includes(res.status) && err?.code !== 'insufficient_quota';
    if (!again || attempt >= 2) throw new AiError((typeof err === 'string' ? err : err?.message) || text.slice(0, 300) || res.statusText, res.status);
    const after = Number(res.headers.get('retry-after'));
    await wait(Math.min(after > 0 ? after * 1000 : 1000 * 2 ** attempt, 20000), signal);
  }
  if (!res.body) throw new AiError('empty reply');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += done ? '\n' : value;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { yield '[DONE]'; return; }
        if (data) yield JSON.parse(data);
      }
      if (done) return;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

const cutOff = () => new AiError('The connection closed before the reply was complete.');

/* ------------------------------------------------------------------ OpenAI: Responses API */

export class ResponsesChat implements AiChat {
  private items: any[] = [];
  constructor(private base: string, private key: string) {}

  user(text: string) { this.items.push({ role: 'user', content: text }); }

  async turn(o: TurnOptions): Promise<Turn> {
    let final: any;
    let refused = false;
    // items are also collected as they finish, for servers that leave them out of the last event
    const items: any[] = [];
    for await (const e of events(`${this.base}/responses`, this.key, {
      model: o.model,
      instructions: o.system,
      input: this.items,
      tools: o.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: plainSchema(t.schema), strict: false })),
      ...(o.effort ? { reasoning: { effort: o.effort } } : {}),
      include: ['reasoning.encrypted_content'],
      store: false, // nothing is kept on the server: the conversation is sent each time
      stream: true,
    }, o.signal)) {
      if (e.type === 'response.output_text.delta') o.onText(e.delta);
      else if (e.type === 'response.refusal.delta') { refused = true; o.onText(e.delta); }
      else if (e.type === 'response.output_item.done') items.push(e.item);
      else if (e.type === 'response.completed' || e.type === 'response.incomplete') { final = e.response; break; }
      else if (e.type === 'response.failed') throw new AiError(e.response?.error?.message ?? 'The request failed.');
      else if (e.type === 'error') throw new AiError(e.message ?? e.error?.message ?? 'The request failed.');
    }
    if (!final) throw cutOff();
    const output: any[] = final.output?.length ? final.output : items;
    if (final.status === 'incomplete') {
      // a cut-off reply: keep its text only (its reasoning and calls are not complete)
      const text = output.filter((i) => i.type === 'message').flatMap((i) => i.content ?? []).map((c: any) => c.text ?? c.refusal ?? '').join('');
      this.items.push({ role: 'assistant', content: text || '(incomplete)' });
      return { stop: final.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'length', calls: [] };
    }
    this.items.push(...output);
    const calls = output.filter((i) => i.type === 'function_call').map((i) => parseCall(i.call_id, i.name, i.arguments ?? ''));
    return { stop: calls.length ? 'tools' : refused ? 'refusal' : 'done', calls };
  }

  results(r: { call: ToolCall; result: ToolResult }[]) {
    for (const { call, result } of r) {
      this.items.push({
        type: 'function_call_output',
        call_id: call.id,
        output: result.images?.length
          ? [{ type: 'input_text', text: resultText(result) }, ...result.images.map((img) => ({ type: 'input_image', image_url: dataUrl(img), detail: 'auto' }))]
          : resultText(result),
      });
    }
  }

  repair() {
    const answered = new Set(this.items.filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
    for (const i of this.items.filter((x) => x.type === 'function_call' && !answered.has(x.call_id))) {
      this.items.push({ type: 'function_call_output', call_id: i.call_id, output: 'Interrupted by the user.' });
    }
    const last = this.items.at(-1);
    if (last && (last.role === 'user' || last.type === 'function_call_output')) this.items.push({ role: 'assistant', content: '(interrupted)' });
  }
}

/* ------------------------------------------------------------------ Chat Completions */

export class CompletionsChat implements AiChat {
  private messages: any[] = [];
  private made = 0;
  constructor(private base: string, private key: string) {}

  user(text: string) { this.messages.push({ role: 'user', content: text }); }

  async turn(o: TurnOptions): Promise<Turn> {
    const calls: any[] = [];
    const at = new Map<number, any>(); // stream index -> the call being received
    const extra: any = {};
    let text = '';
    let finish: string | undefined;
    let done = false;
    for await (const e of events(`${this.base}/chat/completions`, this.key, {
      model: o.model,
      messages: [{ role: 'system', content: o.system }, ...this.messages],
      tools: o.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: plainSchema(t.schema) } })),
      ...(o.effort ? { reasoning_effort: o.effort } : {}),
      stream: true,
    }, o.signal)) {
      if (e === '[DONE]') { done = true; break; }
      if (e.error) throw new AiError(e.error.message ?? String(e.error), Number(e.error.code) || undefined);
      const c = e.choices?.[0];
      if (!c) continue;
      const d = c.delta ?? {};
      if (d.content) { text += d.content; o.onText(d.content); }
      // provider data that has to come back unchanged (Gemini thought signatures, OpenRouter reasoning)
      if (d.extra_content) extra.extra_content = d.extra_content;
      if (Array.isArray(d.reasoning_details)) (extra.reasoning_details ??= []).push(...d.reasoning_details);
      for (const part of d.tool_calls ?? []) {
        const { index = 0, id, type: _type, function: f, ...rest } = part;
        let call = at.get(index);
        // some servers send every parallel call with index 0: another id is another call
        if (!call || (id && call.id && id !== call.id)) {
          call = { id, type: 'function', function: { name: '', arguments: '' } };
          at.set(index, call);
          calls.push(call);
        }
        if (id) call.id = id;
        if (f?.name) call.function.name = f.name;
        if (f?.arguments) call.function.arguments += typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments);
        Object.assign(call, rest);
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
    if (!finish && !done) throw cutOff();
    if (finish === 'length' || finish === 'content_filter') {
      // calls that may be cut off must not run
      this.messages.push({ role: 'assistant', content: text || '(incomplete)' });
      return { stop: finish === 'length' ? 'length' : 'refusal', calls: [] };
    }
    for (const c of calls) c.id ||= `call_${++this.made}`;
    const parsed = calls.map((c) => parseCall(c.id, c.function.name, c.function.arguments));
    // servers parse the arguments they get back: broken ones would fail every later request
    parsed.forEach((p, i) => { if (p.invalid || !calls[i].function.arguments.trim()) calls[i].function.arguments = '{}'; });
    this.messages.push({ role: 'assistant', content: text || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}), ...extra });
    return { stop: calls.length ? 'tools' : 'done', calls: parsed };
  }

  results(r: { call: ToolCall; result: ToolResult }[]) {
    for (const { call, result } of r) this.messages.push({ role: 'tool', tool_call_id: call.id, content: resultText(result) });
    // tool messages carry text only: the pictures follow as a user message
    const withImages = r.filter((x) => x.result.images?.length);
    if (withImages.length) {
      this.messages.push({ role: 'user', content: withImages.flatMap(({ call, result }) => [
        { type: 'text', text: `Image result of ${call.name}:` },
        ...result.images!.map((img) => ({ type: 'image_url', image_url: { url: dataUrl(img) } })),
      ]) });
    }
  }

  repair() {
    const last = this.messages.at(-1);
    if (last?.role === 'assistant' && last.tool_calls) {
      for (const c of last.tool_calls) this.messages.push({ role: 'tool', tool_call_id: c.id, content: 'Interrupted by the user.' });
    } else if (!last || last.role === 'assistant') return;
    this.messages.push({ role: 'assistant', content: '(interrupted)' });
  }
}
