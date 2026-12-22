/* The assistant's Claude adapter (Messages API). */
import Anthropic from '@anthropic-ai/sdk';
import { toBase64, type ToolResult } from '@ustapdf/core';
import type { AiChat, ToolCall, Turn, TurnOptions } from './ai-chat';

export class AnthropicChat implements AiChat {
  private history: any[] = [];
  private client: Anthropic;
  constructor(apiKey: string) { this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true }); }

  user(text: string) { this.history.push({ role: 'user', content: [{ type: 'text', text }] }); }

  async turn(o: TurnOptions): Promise<Turn> {
    const stream = this.client.beta.messages.stream({
      model: o.model,
      max_tokens: 64000,
      thinking: { type: 'adaptive' },
      output_config: { effort: o.effort as any },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: o.system, cache_control: { type: 'ephemeral' } }],
      tools: o.tools.map((t) => ({ name: t.name, description: t.description, input_schema: { type: 'object', ...t.schema }, eager_input_streaming: true })) as any,
      messages: this.history,
    } as any, { signal: o.signal });
    stream.on('text', (delta: string) => o.onText(delta));
    const msg: any = await stream.finalMessage();
    this.history.push({ role: 'assistant', content: msg.content });
    switch (msg.stop_reason) {
      case 'refusal': return { stop: 'refusal', calls: [] };
      case 'max_tokens': {
        // a tool call cut off mid-input must not run
        this.history.pop();
        const content = msg.content.filter((b: any) => b.type !== 'tool_use');
        if (content.length) this.history.push({ role: 'assistant', content });
        return { stop: 'length', calls: [] };
      }
      case 'pause_turn': return { stop: 'again', calls: [] };
      case 'tool_use': return { stop: 'tools', calls: msg.content.filter((b: any) => b.type === 'tool_use').map((b: any) => ({ id: b.id, name: b.name, input: b.input ?? {} })) };
      default: return { stop: 'done', calls: [] };
    }
  }

  results(r: { call: ToolCall; result: ToolResult }[]) {
    this.history.push({ role: 'user', content: r.map(({ call, result }) => ({ type: 'tool_result', tool_use_id: call.id, content: toolResultContent(result), ...(result.isError ? { is_error: true } : {}) })) });
  }

  /** every tool_use needs a tool_result */
  repair() {
    const last = this.history.at(-1);
    if (last?.role === 'assistant' && last.content.some((b: any) => b.type === 'tool_use')) {
      this.history.push({ role: 'user', content: last.content.filter((b: any) => b.type === 'tool_use').map((b: any) => ({ type: 'tool_result', tool_use_id: b.id, content: 'Interrupted by the user.', is_error: true })) });
      this.history.push({ role: 'assistant', content: [{ type: 'text', text: '(interrupted)' }] });
    } else if (last?.role === 'user') {
      this.history.push({ role: 'assistant', content: [{ type: 'text', text: '(interrupted)' }] });
    }
  }
}

function toolResultContent(r: ToolResult): any[] {
  const content: any[] = [{ type: 'text', text: r.text || (r.isError ? 'Error' : 'OK') }];
  for (const img of r.images ?? []) content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: toBase64(img.data) } });
  return content;
}

export const isAnthropicAbort = (e: unknown) => e instanceof Anthropic.APIUserAbortError;
export const anthropicStatus = (e: unknown) => (e instanceof Anthropic.APIError ? ` (${e.status ?? ''})` : undefined);
