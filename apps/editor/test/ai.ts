// The assistant's OpenAI-style adapters against a scripted local server: request format, streamed
// tool calls, images, errors, interruptions. No network, no API key.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableTools, toolJsonSchema } from '@ustapdf/core';
import { AnthropicChat } from '../src/ai-anthropic';
import { CompletionsChat, plainSchema, ResponsesChat, type TurnOptions } from '../src/ai-chat';

let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };

type Reply = { status?: number; json?: unknown; events?: unknown[]; hang?: boolean };
const replies: Reply[] = [];
const seen: { url: string; auth?: string; body: any }[] = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  seen.push({ url: req.url!, auth: req.headers.authorization, body: JSON.parse(body) });
  const r = replies.shift()!;
  if (r.json) { res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.json)); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const text = r.events!.map((e) => (typeof e === 'string' ? `data: ${e}\n\n` : `event: x\r\ndata: ${JSON.stringify(e)}\r\n\r\n`)).join('');
  // cut in awkward places (inside lines and inside a UTF-8 character)
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += 37) { res.write(bytes.subarray(i, i + 37)); await new Promise((d) => setImmediate(d)); }
  if (!r.hang) res.end();
});
await new Promise<void>((d) => server.listen(0, '127.0.0.1', d));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

let said = '';
const tools = availableTools({ files: true, engine: true, ocr: true }).map((t) => ({ name: t.name, description: t.description, schema: toolJsonSchema(t) }));
const opts = (o: Partial<TurnOptions> = {}): TurnOptions => ({ model: 'm', effort: 'low', system: 'SYS', tools, signal: new AbortController().signal, onText: (d) => { said += d; }, ...o });
const last = () => seen.at(-1)!;
const png = { mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) };
const fails = async (p: Promise<unknown>) => { try { await p; return undefined; } catch (e: any) { return e; } };

/* ---- schemas */
{
  const bad: string[] = [];
  const walk = (s: any, at: string) => {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s)) return s.forEach((x, i) => walk(x, `${at}[${i}]`));
    for (const [k, v] of Object.entries<any>(s)) {
      if (k === 'properties') { for (const [n, p] of Object.entries(v)) walk(p, `${at}.${n}`); continue; }
      if (['$schema', 'propertyNames', 'additionalItems', 'pattern', 'format', 'const', 'exclusiveMinimum', 'exclusiveMaximum'].includes(k) || (k === 'items' && Array.isArray(v))) bad.push(`${at}:${k}`);
      if (k !== 'enum' && k !== 'required') walk(v, `${at}/${k}`);
    }
  };
  for (const t of tools) walk(plainSchema(t.schema), t.name);
  check(!bad.length, `all ${tools.length} tool schemas use the plain subset ${bad.slice(0, 5).join(' ')}`);
  {
    const { fitTools, RARE_TOOLS, TOOL_LIMIT } = await import('../src/ai-tools');
    // the editor adds a handful of its own tools and the plan tool
    const all = [...tools, ...Array.from({ length: 8 }, (_, i) => ({ name: `editor_${i}` }))];
    const fit = fitTools(all);
    const gone = all.filter((t) => !fit.includes(t)).map((t) => t.name);
    check(fit.length <= TOOL_LIMIT && gone.every((n) => RARE_TOOLS.includes(n)) && fit.some((t) => t.name === 'editor_7') && RARE_TOOLS.every((n) => tools.some((t) => t.name === n)), `within the 128-tool limit: ${all.length} tools, ${gone.length} rarely needed ones left out (${gone.slice(0, 4).join(', ')}…)`);
    check(fitTools(all.slice(0, 100)).length === 100, 'a list that fits is not cut');
  }
  check(tools.every((t) => Object.keys((t.schema as any).properties ?? {}).join() === Object.keys(plainSchema(t.schema).properties ?? {}).join()), 'no parameter is lost');
}

/* ---- Responses (OpenAI) */
{
  const c = new ResponsesChat(base, 'k1');
  c.user('sil');
  const out = [{ type: 'reasoning', id: 'rs1', encrypted_content: 'ENC', summary: [] }, { type: 'function_call', id: 'fc1', call_id: 'c1', name: 'delete_pages', arguments: '{"pages":"3"}' }, { type: 'function_call', id: 'fc2', call_id: 'c2', name: 'render_page', arguments: '{oops' }];
  replies.push({ events: [{ type: 'response.output_text.delta', delta: 'Siliyorum ğüş' }, { type: 'response.completed', response: { status: 'completed', output: out } }] });
  said = '';
  const t = await c.turn(opts());
  const b = last().body;
  check(last().url === '/v1/responses' && last().auth === 'Bearer k1' && b.store === false && b.reasoning.effort === 'low' && b.instructions === 'SYS', 'responses: request');
  check(b.tools[0].type === 'function' && b.tools[0].name && b.tools[0].strict === false, 'responses: tool format');
  check(said === 'Siliyorum ğüş', 'responses: streamed text');
  check(t.stop === 'tools' && t.calls[0].id === 'c1' && t.calls[0].input.pages === '3' && !t.calls[0].invalid && t.calls[1].invalid, 'responses: calls, broken arguments flagged');
  c.results([{ call: t.calls[0], result: { text: 'ok' } }, { call: t.calls[1], result: { text: 'img', images: [png] } as any }]);
  replies.push({ events: [{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Bitti' }] }] } }] });
  const t2 = await c.turn(opts());
  const inp = last().body.input;
  check(t2.stop === 'done' && inp[1].encrypted_content === 'ENC' && inp[4].output === 'ok' && inp[5].output[1].image_url === 'data:image/png;base64,AQID', 'responses: reasoning and results sent back');
  c.user('x');
  replies.push({ events: [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [out[0], { ...out[1], call_id: 'c9' }] } }] });
  check((await c.turn(opts())).stop === 'length', 'responses: length limit');
  c.user('y');
  replies.push({ events: [{ type: 'response.output_text.delta', delta: 'a' }] });
  check(/closed/.test((await fails(c.turn(opts())))?.message), 'responses: cut-off stream is an error');
  c.repair();
  c.user('z');
  replies.push({ events: [{ type: 'response.completed', response: { status: 'completed', output: [] } }] });
  await c.turn(opts());
  const roles = last().body.input.slice(-5).map((i: any) => i.role).join();
  check(roles === 'user,assistant,user,assistant,user' && !JSON.stringify(last().body.input).includes('c9'), 'responses: valid history after errors');
}

/* ---- Chat Completions (Gemini, compatible servers) */
{
  const c = new CompletionsChat(base, '');
  c.user('sil');
  const d = (delta: any, finish_reason: any = null) => ({ choices: [{ delta, finish_reason }] });
  replies.push({ events: [
    d({ role: 'assistant', content: 'Tamam' }),
    d({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'delete_pages', arguments: '{"pa' }, extra_content: { google: { thought_signature: 'SIG' } } }] }),
    d({ tool_calls: [{ index: 0, function: { arguments: 'ges":"3"}' } }] }),
    d({ tool_calls: [{ index: 0, id: 'b', type: 'function', function: { name: 'render_page', arguments: '' } }] }),
    d({}, 'stop'), '[DONE]'] });
  const t = await c.turn(opts());
  check(last().url === '/v1/chat/completions' && last().auth === undefined && last().body.messages[0].content === 'SYS' && last().body.tools[0].function.name && last().body.reasoning_effort === 'low', 'completions: request, no key needed');
  check(t.stop === 'tools' && t.calls.length === 2 && t.calls[0].input.pages === '3' && t.calls[1].name === 'render_page' && !t.calls[1].invalid, 'completions: parallel calls that share index 0');
  c.results([{ call: t.calls[0], result: { text: 'no', isError: true } }, { call: t.calls[1], result: { text: 'img', images: [png] } as any }]);
  replies.push({ events: [d({ content: 'Bitti' }, 'stop')] });
  const t2 = await c.turn(opts({ effort: undefined }));
  const m = last().body.messages;
  check(t2.stop === 'done' && m[2].tool_calls[0].extra_content.google.thought_signature === 'SIG' && m[2].tool_calls[1].function.arguments === '{}', 'completions: thought signature sent back');
  check(m[3].tool_call_id === 'a' && m[3].content === 'Error: no' && m[4].role === 'tool' && m[5].role === 'user' && m[5].content[1].image_url.url.startsWith('data:image/png'), 'completions: results, then the pictures');
  check(!('reasoning_effort' in last().body), 'completions: no effort when the provider has none');

  c.user('w');
  replies.push({ status: 503, json: { error: { message: 'busy' } } }, { events: [d({ content: 'x' }, 'length')] });
  const n = seen.length;
  check((await c.turn(opts())).stop === 'length' && seen.length === n + 2, 'completions: a busy server is tried again');
  c.user('v');
  replies.push({ status: 400, json: [{ error: { message: 'bad model', code: 400 } }] });
  const e = await fails(c.turn(opts()));
  check(e?.message === 'bad model' && e.status === 400, 'completions: error message and status');
  c.repair();
  c.user('u');
  const ac = new AbortController();
  replies.push({ events: [d({ content: 'başladı' })], hang: true });
  const err = await fails(c.turn(opts({ signal: ac.signal, onText: () => ac.abort() })));
  check(err?.name === 'AbortError', 'completions: stop while streaming');
  c.repair();
  c.user('t');
  replies.push({ events: [d({ tool_calls: [{ function: { name: 'get_info', arguments: '{}' } }] }, 'tool_calls')] });
  const t3 = await c.turn(opts());
  check(t3.calls[0].id && last().body.messages.at(-2).content === '(interrupted)', 'completions: history valid after a stop; missing call id made up');
  c.repair();
  c.user('s');
  replies.push({ events: [d({ content: 'ok' }, 'stop')] });
  await c.turn(opts());
  check(last().body.messages.slice(-4).map((x: any) => x.role).join() === 'assistant,tool,assistant,user', 'completions: unanswered call repaired');
}

/* ---- Claude: the request keeps its shape, a reply is turned into calls and results */
{
  const real = globalThis.fetch;
  const bodies: any[] = [];
  const reply = (stop: string, block: any, delta: any) => [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const queue = [
    reply('tool_use', { type: 'tool_use', id: 'tu1', name: 'delete_pages', input: {} }, { type: 'input_json_delta', partial_json: '{"pages":"3"}' }),
    reply('end_turn', { type: 'text', text: '' }, { type: 'text_delta', text: 'Bitti' }),
  ];
  globalThis.fetch = (async (_u: any, init: any) => { bodies.push(JSON.parse(init.body)); return new Response(queue.shift()!, { headers: { 'content-type': 'text/event-stream' } }); }) as any;
  const c = new AnthropicChat('k');
  c.user('sil');
  const t = await c.turn(opts());
  c.results([{ call: t.calls[0], result: { text: 'no', isError: true } }]);
  said = '';
  const t2 = await c.turn(opts());
  globalThis.fetch = real;
  const b = bodies[0];
  check(b.max_tokens === 64000 && b.thinking.type === 'adaptive' && b.output_config.effort === 'low' && b.fallbacks === 'default' && b.stream && b.system[0].cache_control.type === 'ephemeral' && b.tools[0].eager_input_streaming && b.tools[0].input_schema.type === 'object', 'claude: request');
  const r = bodies[1].messages[2].content[0];
  check(t.stop === 'tools' && t.calls[0].input.pages === '3' && r.type === 'tool_result' && r.tool_use_id === 'tu1' && r.is_error, 'claude: call and result');
  check(t2.stop === 'done' && said === 'Bitti', 'claude: streamed text');
}

// plan first: nothing that changes runs before the user's yes, and afterwards only what was in the plan
{
  const { changes, readPlan, refusal, PLAN_TOOL } = await import('../src/ai-plan');
  check(!changes('get_text') && !changes('render_page') && !changes('open_pdf') && !changes('undo') && !changes('show_page') && !changes(PLAN_TOOL), 'plan: looking and undo need no approval');
  check(changes('delete_pages') && changes('save_pdf') && changes('redact') && changes('export_document') && changes('fill_form'), 'plan: changing, saving and exporting need approval');
  check(/has not seen a plan/.test(refusal('delete_pages', { pages: '3' }, undefined) ?? '') && refusal('get_text', {}, undefined) === undefined, 'plan: a changing tool is refused before a plan, reading is not');
  const plan = readPlan({ summary: 'Sayfa 3 silinir', steps: [{ tool: 'search_text', what: 'bakar' }, { tool: 'delete_pages', what: '3. sayfayı siler' }, { tool: 'add_page_numbers', what: 'numara ekler' }, { tool: 'save_pdf', what: 'kaydeder' }] }) as any;
  check(plan.steps?.length === 3 && plan.steps[0].irreversible && !plan.steps[1].irreversible && plan.steps[2].writes && plan.summary === 'Sayfa 3 silinir', 'plan: steps that change are kept, irreversible and file-writing ones are marked');
  const ok = new Set<string>(plan.steps.map((x: any) => x.tool));
  check(refusal('delete_pages', {}, ok) === undefined && /not in the plan/.test(refusal('redact', {}, ok) ?? ''), 'plan: after a yes only the tools of the plan run');
  check(refusal('run_pipeline', { steps: [{ tool: 'delete_pages' }, { tool: 'get_text' }, { tool: 'add_page_numbers' }] }, ok) === undefined && /redact/.test(refusal('run_pipeline', { steps: [{ tool: 'delete_pages' }, { tool: 'redact' }] }, ok) ?? ''), 'plan: a pipeline runs when every changing step in it was approved');
  check('error' in readPlan({ steps: [] }) && 'error' in readPlan({ steps: [{ tool: 'no_such_tool', what: 'x' }] }) && 'error' in readPlan({ steps: [{ tool: 'get_text', what: 'x' }] }) && 'error' in readPlan({ steps: [{ tool: 'run_pipeline', what: 'x' }] }) && 'error' in readPlan(undefined), 'plan: an empty plan, an unknown tool, a plan of reading only and a bare pipeline are sent back');
}

// reading aloud: the page as sentences in reading order, each with its place
{
  const { sentencesOf, looksTurkish } = await import('../src/speak-text');
  const item = (str: string, x: number, y: number, size = 10) => ({ str, x, y, width: str.length * size * 0.5, height: size, fontSize: size, fontName: 'F1' });
  const pt = { page: 1, width: 595, height: 842, text: '', items: [
    item('Rapor Başlığı', 56, 60, 18),
    item('Dr. Ayşe geldi. Toplantı 3.5 saat sürdü ve herkes ka-', 56, 100), item('tıldı. Sonra "Bitti!" dedi. Madde 3. bölümde yazılı', 56, 113), item('olan uygulanır.', 56, 126),
    item('İkinci paragraf burada başlar ve tek cümledir.', 56, 160),
    item('7', 290, 810),
  ] };
  const s = sentencesOf(pt as any);
  const texts = s.map((x) => x.text);
  check(JSON.stringify(texts) === JSON.stringify(['Rapor Başlığı', 'Dr. Ayşe geldi.', 'Toplantı 3.5 saat sürdü ve herkes katıldı.', 'Sonra "Bitti!" dedi.', 'Madde 3. bölümde yazılı olan uygulanır.', 'İkinci paragraf burada başlar ve tek cümledir.']), `speak: sentences (${JSON.stringify(texts)})`);
  const two = s[2]?.rects ?? [];
  check(two.length === 2 && two[0].y === 100 && two[1].y === 113 && two[0].x > 100 && two[1].x === 56 && two[1].width < 60, 'speak: a sentence over two lines has its part of each line');
  check(looksTurkish('Bu belge şirketin yıllık raporudur ve çok önemlidir.') && !looksTurkish('This is the annual report of the company and it is very important.'), 'speak: Turkish is told from English');
}

/* ---- the offer to read a scanned document */
{
  const { scanOffer, ocrOutcome } = await import('../src/scan-offer');
  check(scanOffer(undefined).kind === 'none' && scanOffer({ pages: [], checked: 2, total: 2 }).kind === 'none', 'scan: a document without scanned pages gets no offer to read it');
  check(scanOffer({ pages: [1, 2], checked: 2, total: 2 }).kind === 'ask' && scanOffer({ pages: [3], checked: 9, total: 9 }).kind === 'note' && scanOffer({ pages: [1], checked: 2, total: 2 }).kind === 'ask', 'scan: scanned pages are offered; one picture page in a long document is a note');
  const had = ocrOutcome([{ words: 0, skipped: 'page already has text (use force)' }, { words: 0, skipped: 'page already has text (use force)' }]);
  check(had.words === 0 && had.read === 0 && had.hadText === 2, 'scan: pages left because they have text are not "nothing found"');
  const mix = ocrOutcome([{ words: 120 }, { words: 0, skipped: 'page already has text (use force)' }, { words: 0 }]);
  check(mix.words === 120 && mix.read === 2 && mix.hadText === 1 && ocrOutcome(undefined).words === 0, 'scan: pages read and pages left are counted apart');
  const other = ocrOutcome([{ page: 1, words: 0, skipped: 'the writing could not be read as tur+eng', unread: true }, { page: 2, words: 30 }]);
  check(other.unread.join() === '1' && other.hadText === 0 && other.read === 1, 'scan: a page in another alphabet is not reported as one that has text');
  const { scanLanguages } = await import('../src/scan-offer');
  check(scanLanguages('tr').some((l) => l.code === 'ara' && l.name === 'Arapça') && scanLanguages('en').some((l) => l.code === 'rus' && l.name === 'Russian'), 'scan: the languages to choose from have names');
}

/* ---- printing: one printed page per PDF page, in the page's own size */
{
  const { printPlan } = await import('../src/print-plan');
  const a4 = { width: 595.28, height: 841.89 }, wide = { width: 841.89, height: 595.28 };
  const p = printPlan([a4, wide, a4]);
  check(p.pages.length === 3 && p.pages[0].cls === p.pages[2].cls && p.pages[0].cls !== p.pages[1].cls, 'print: pages of one size share a printed page size, another size gets its own');
  check(p.css.includes('size: 595.28pt 841.89pt') && p.css.includes('size: 841.89pt 595.28pt') && p.css.includes('margin: 0') && p.css.includes('body > :not(#printroot) { display: none'), 'print: each size is a page size without margins, and only the pages are printed');
  check(p.dpi === 200 && !p.jpeg && Math.abs(p.pages[0].scale - 200 / 72) < 1e-9, 'print: a short document is drawn at 200 dpi');
  const long = printPlan(Array.from({ length: 61 }, () => a4));
  check(long.dpi === 150 && long.jpeg, 'print: a long document is drawn coarser, to fit in memory');
  const poster = printPlan([{ width: 2384, height: 3370 }]).pages[0].scale;
  check(poster < 200 / 72 && 2384 * 3370 * poster * poster <= 16e6 + 1, 'print: a poster-sized page stays within the picture limit');
}

/* ---- the print window: pages, paper, scaling */
{
  const { parseRange, pickPages, layoutSheets, sheetScale, sheetCss, cleanSettings, DEFAULT_SETTINGS } = await import('../src/print-plan');
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b), near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  check(eq(parseRange('1-3, 5', 9), [1, 2, 3, 5]) && eq(parseRange('7-', 9), [7, 8, 9]) && eq(parseRange('-2', 9), [1, 2]) && eq(parseRange('3-1;9', 9), [3, 2, 1, 9]), 'print: a written page range is read, open ends and backwards included');
  check(parseRange('', 9) === null && parseRange('a', 9) === null && parseRange('0', 9) === null && parseRange('4-12', 9) === null && parseRange('1 2', 9) === null && parseRange('-', 9) === null, 'print: a range that is not one, or names a missing page, is refused');
  const pick = (o: object) => pickPages({ range: 'all', custom: '', subset: 'all', reverse: false, ...o } as any, 5, 3);
  check(eq(pick({}), [1, 2, 3, 4, 5]) && eq(pick({ range: 'current' }), [3]) && eq(pick({ subset: 'odd' }), [1, 3, 5]) && eq(pick({ subset: 'even', reverse: true }), [4, 2]) && eq(pick({ range: 'custom', custom: '2-4', subset: 'odd' }), [3]) && pick({ range: 'custom', custom: 'x' }) === null && eq(pick({ range: 'current', subset: 'even' }), []), 'print: all, current, range, odd/even and reverse choose the pages');
  const a4 = { width: 595.28, height: 841.89 }, wide = { width: 841.89, height: 595.28 }, a3 = { width: 841.89, height: 1190.55 };
  const base = { ...DEFAULT_SETTINGS, margin: 0 };
  let sh = layoutSheets([a4, wide], [1, 2], base);
  check(sh.length === 2 && !sh[0].turned && sh[1].turned && near(sh[1].width, 841.89) && near(sh[1].paperWidth, 595.28) && near(sh[1].paperHeight, 841.89) && near(sh[0].items[0].width, 595.28) && near(sh[1].items[0].x, 0), 'print: a sideways page is read sideways on upright paper, each filling its sheet');
  sh = layoutSheets([a3], [1], base);
  check(near(sh[0].items[0].width, 595.28) && Math.abs(sh[0].items[0].height - 841.89) < 0.2, 'print: fit shrinks a larger page to the paper');
  sh = layoutSheets([a3], [1], { ...base, scale: 'actual' });
  check(near(sh[0].items[0].width, 841.89) && sh[0].items[0].x < 0 && near(sh[0].items[0].x + sh[0].items[0].width / 2, 595.28 / 2), 'print: actual size keeps the size and centres the page, even when it is cut off');
  const a5 = { width: 419.53, height: 595.28 };
  check(near(layoutSheets([a5], [1], { ...base, scale: 'shrink' })[0].items[0].width, 419.53) && near(layoutSheets([a3], [1], { ...base, scale: 'shrink' })[0].items[0].width, 595.28) && near(layoutSheets([a5], [1], { ...base, scale: 'custom', percent: 50 })[0].items[0].width, 209.765), 'print: shrink only makes smaller; a custom scale is a percentage');
  sh = layoutSheets([a4], [1], { ...base, margin: 10 });
  check(sh[0].items[0].x > 28 && sh[0].items[0].y >= 28.3 && sh[0].items[0].width < 595.28 - 56, 'print: the margin is kept free when fitting');
  sh = layoutSheets([a4, a4, a4], [1, 2, 3], { ...base, perSheet: 2 });
  check(sh.length === 2 && sh[0].turned && sh[0].items.length === 2 && sh[1].items.length === 1 && sh[0].items[0].x < sh[0].items[1].x && near(sh[0].items[0].y, sh[0].items[1].y), 'print: two upright pages side by side on a sideways sheet, the rest on the next');
  sh = layoutSheets(Array.from({ length: 5 }, () => a4), [1, 2, 3, 4, 5], { ...base, perSheet: 4 });
  check(sh.length === 2 && !sh[0].turned && sh[0].items[1].x > sh[0].items[0].x && sh[0].items[2].y > sh[0].items[0].y && sh[0].items.every((i) => i.x >= -0.01 && i.y >= -0.01 && i.x + i.width <= sh[0].width + 0.01 && i.y + i.height <= sh[0].height + 0.01), 'print: four on a sheet go left to right, then down, inside the sheet');
  sh = layoutSheets([a3, wide], [2, 1], { ...base, paper: 'own', perSheet: 4, scale: 'custom', percent: 30 });
  check(sh.length === 2 && near(sh[0].paperWidth, 841.89) && near(sh[1].paperHeight, 1190.55) && !sh[0].turned && near(sh[0].items[0].width, 841.89), 'print: own size puts every page on paper of its size, whatever else is set');
  check(near(sheetScale(sh[0], 300, 1), 300 / 72) && near(sheetScale(sh[0], 300, 40), 200 / 72) && near(sheetScale(sh[0], 300, 61), 150 / 72) && near(sheetScale(sh[0], 150, 1), 150 / 72) && sheetScale({ ...sh[0], width: 5000, height: 5000 }, 300, 1) < 1, 'print: quality is kept for a short job and lowered for a long one or a huge sheet');
  const css = sheetCss(layoutSheets([a4, wide], [1, 2], base));
  check(css.cls[0] === css.cls[1] && css.css.includes('size: 595.28pt 841.89pt') && !css.css.includes('size: 841.89pt'), 'print: every sheet is sent as the same upright paper');
  const c = cleanSettings({ printer: 7, copies: 5000, paper: 'B5', perSheet: 3, margin: -4, quality: 999, gray: 'yes', duplex: 'long', scale: 'actual' });
  check(c.printer === '' && c.copies === 999 && c.paper === 'A4' && c.perSheet === 1 && c.margin === 0 && c.quality === 200 && c.gray === false && c.duplex === 'long' && c.scale === 'actual' && eq(cleanSettings(null), DEFAULT_SETTINGS), 'print: saved settings that make no sense fall back to the defaults');
}

/* ---- recent files, and what is offered after a crash */
{
  const { recentAdd, recentRemove, recentClean, folderOf, recoverable } = await import('../src/recent-list');
  const r = (name: string, path: string, at = 1) => ({ name, path, at });
  let list = recentAdd(recentAdd(recentAdd([], r('a.pdf', 'C:\\x\\a.pdf')), r('b.pdf', 'C:\\x\\b.pdf')), r('a.pdf', 'c:/x/A.pdf', 5));
  check(list.length === 2 && list[0].at === 5 && list[1].name === 'b.pdf', 'recent: a file opened again moves to the top and is listed once');
  list = Array.from({ length: 20 }, (_, i) => r(`f${i}.pdf`, `C:\\f${i}.pdf`)).reduce((l, e) => recentAdd(l, e), [] as ReturnType<typeof recentAdd>);
  check(list.length === 12 && list[0].name === 'f19.pdf' && recentRemove(list, 'c:/F19.pdf').length === 11, 'recent: the list keeps its newest twelve, and a file can be taken off');
  check(recentClean([r('a', 'p'), null, { name: 'x' }, 'y', r('b', '')]).length === 1 && recentClean('x').length === 0, 'recent: a saved list that is damaged is read as far as it makes sense');
  check(folderOf('C:\\Users\\me\\a.pdf') === 'C:\\Users\\me' && folderOf(`C:\\${'long\\'.repeat(20)}a.pdf`).length <= 47 && folderOf(`C:\\${'long\\'.repeat(20)}a.pdf`).includes('…'), 'recent: a long folder is shortened in the middle');
  const u = (id: string, session: string, at: number) => ({ id, session, name: id, at, bytes: new Uint8Array(1) });
  const all = [u('1', 'old', 10), u('2', 'old', 30), u('3', 'other', 20), u('4', 'me', 40)];
  const got = recoverable(all, { clean: false, alive: { other: 99000 }, now: 100000, session: 'me' });
  check(got.length === 2 && got[0].id === '2' && got[1].id === '1', 'recovery: work of a window that is gone is offered, newest first; a running window keeps its own');
  check(recoverable(all, { clean: true, alive: {}, now: 100000, session: 'me' }).length === 0 && recoverable(all, { clean: false, alive: { other: 1000 }, now: 100000, session: 'me' }).length === 3, 'recovery: nothing after a proper exit; a window silent for long counts as gone');
}

/* ---- frames keep coming in a covered window */
{
  const { steadyFrames } = await import('../src/raf');
  const frames = new Map<number, FrameRequestCallback>(), timers = new Map<number, () => void>(); let n = 0;
  const host = { requestAnimationFrame: (cb: FrameRequestCallback) => { frames.set(++n, cb); return n; }, cancelAnimationFrame: (id: number) => { frames.delete(id); }, setTimeout: (fn: () => void) => { timers.set(++n, fn); return n; }, clearTimeout: (id: number) => { timers.delete(id); }, now: () => 42 };
  const s = steadyFrames(host); const got: number[] = [];
  s.requestAnimationFrame((time) => got.push(time));
  [...frames.values()][0](7);
  check(got.length === 1 && got[0] === 7 && timers.size === 0, 'frames: a frame that comes is used once and its timer is dropped');
  s.requestAnimationFrame((time) => got.push(time));
  [...timers.values()][0]();
  check(got.length === 2 && got[1] === 42 && frames.size === 1, 'frames: a frame that does not come is given by the timer, and the real one is cancelled');
  const id = s.requestAnimationFrame(() => got.push(-1));
  s.cancelAnimationFrame(id);
  check(got.length === 2 && timers.size === 0, 'frames: a cancelled frame never runs');
}

/* ---- editing the bookmark tree */
{
  const o = await import('../src/outline-edit');
  const names = (items: any[]): string => items.map((i) => i.title + (i.children ? `(${names(i.children)})` : '')).join(' ');
  const base = [{ title: 'A', page: 1 }, { title: 'B', page: 2, children: [{ title: 'B1', page: 3 }, { title: 'B2', page: 4 }] }, { title: 'C', page: 5 }];
  check(names(o.markAdd(base, { title: 'N', page: 9 })) === 'A B(B1 B2) C N' && names(o.markAdd(base, { title: 'N', page: 9 }, [1, 0])) === 'A B(B1 N B2) C' && names(base) === 'A B(B1 B2) C', 'bookmarks: a new one goes to the end or after another, and the tree given is not touched');
  check(names(o.markRename(base, [1, 1], ' X ')) === 'A B(B1 X) C' && names(o.markRename(base, [0], '  ')) === 'A B(B1 B2) C' && names(o.markRemove(base, [1])) === 'A C' && names(o.markRemove(base, [1, 0])) === 'A B(B2) C', 'bookmarks: rename and delete, a sub-tree goes with its bookmark');
  check(names(o.markMove(base, [0], [2], 'after')) === 'B(B1 B2) C A' && names(o.markMove(base, [2], [0], 'before')) === 'C A B(B1 B2)' && names(o.markMove(base, [0], [1, 0], 'child')) === 'B(B1(A) B2) C' && names(o.markMove(base, [1, 1], [0], 'before')) === 'B2 A B(B1) C', 'bookmarks: moving before, after and into another keeps the rest in order');
  check(o.markMove(base, [1], [1, 0], 'child') === base && o.markMove(base, [1], [1], 'after') === base && o.markMove(base, [7], [0], 'after') === base, 'bookmarks: a bookmark cannot be moved into itself, and a missing one changes nothing');
  check(names(o.markStep(base, [0], 1)) === 'B(B1 B2) A C' && names(o.markStep(base, [2], -1)) === 'A C B(B1 B2)' && o.markStep(base, [0], -1) === base && o.markStep(base, [2], 1) === base, 'bookmarks: up and down stop at the ends');
  check(names(o.markIndent(base, [2])) === 'A B(B1 B2 C)' && o.markIndent(base, [0]) === base && names(o.markOutdent(base, [1, 0])) === 'A B(B2) B1 C' && o.markOutdent(base, [0]) === base && o.markCount(base) === 5, 'bookmarks: one level deeper goes under the one above, one level up comes after its parent');
}

/* ---- the comments list: order and filters */
{
  const { commentView, commentFacets, DEFAULT_VIEW } = await import('../src/comment-list');
  const c = (page: number, index: number, type: string, author?: string, modified?: string, contents?: string, y = 0) => ({ page, index, type, author, modified, contents, rect: { x: 0, y, width: 1, height: 1 } });
  const list = [c(2, 0, 'Text', 'Zeynep', '2026-03-01T10:00:00.000Z', 'İkinci sayfa notu'), c(1, 1, 'Highlight', 'Ali', '2026-05-01T10:00:00.000Z', 'önemli', 300), c(1, 0, 'Text', undefined, undefined, 'tarihsiz', 100), c(3, 0, 'Highlight', 'Çağrı', '2026-04-01T10:00:00.000Z')];
  const ids = (v: object) => commentView(list, { ...DEFAULT_VIEW, ...v } as any, 'tr').map((x) => `${x.page}.${x.index}`).join(' ');
  check(ids({}) === '1.0 1.1 2.0 3.0' && ids({ sort: 'date' }) === '1.1 3.0 2.0 1.0' && ids({ sort: 'author' }) === '1.1 3.0 2.0 1.0' && ids({ sort: 'type' }) === '1.1 3.0 1.0 2.0', 'comments: by page as read, newest first with undated last, by author in Turkish order, by kind');
  check(ids({ type: 'Text' }) === '1.0 2.0' && ids({ author: 'Ali' }) === '1.1' && ids({ text: 'İKİNCİ' }) === '2.0' && ids({ text: 'zeynep' }) === '2.0' && ids({ type: 'Text', text: 'yok' }) === '', 'comments: kind, author and text filters work together, case folded the Turkish way');
  const f = commentFacets(list, 'tr');
  check(f.types.join() === 'Highlight,Text' && f.authors.join() === 'Ali,Çağrı,Zeynep' && list[0].page === 2, 'comments: the kinds and authors to choose from are listed once, and the list given is left as it was');
}

/* ---- units of length */
{
  const { lengthText, rulerSteps, unitOf, UNITS } = await import('../src/units');
  check(lengthText(595.28, 'mm', 'tr') === '210,0' && lengthText(595.28, 'in', 'en') === '8.27' && lengthText(595.28, 'pt', 'en') === '595' && unitOf('in') === 'in' && unitOf('furlong') === 'mm' && unitOf(null) === 'mm', 'units: a length is shown in millimetres, inches or points, in the language\'s number format');
  const mm = rulerSteps('mm', 4), inch = rulerSteps('in', 96), tiny = rulerSteps('mm', 0.01);
  check(mm.major === 20 && mm.parts === 10 && inch.major === 0.5 && inch.parts === 8 && tiny.major === 1000 && rulerSteps('pt', 1.33).major === 50 && UNITS.in.perPoint * 72 === 1, 'units: the ruler numbers stay readable at every zoom, and inches are divided in eighths');
}

/* ---- comments as objects: picking, resizing, threads */
{
  const { hitAnnotation, resizeBox, polygonCloses, movable, resizable } = await import('../src/annot-hit');
  const { commentThreads, commentView, DEFAULT_VIEW } = await import('../src/comment-list');
  {
    const at = { page: 1, type: 'Text', rect: { x: 0, y: 0, width: 1, height: 1 } }, forms = ['ISPARTA ŞUBE', 'ısparta şube', 'Isparta s\u0327ube', 'İSPARTA ŞUBE'];
    const list = forms.map((contents, index) => ({ ...at, index, contents }));
    for (const text of forms) check(commentView(list, { ...DEFAULT_VIEW, text }, 'tr').length === 4, `the comment filter finds every form of ı, I, i and İ for “${text}”`);
  }
  const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const spots = [
    { page: 1, index: 0, type: 'Square', rect: box(100, 100, 200, 100) },
    { page: 1, index: 1, type: 'Highlight', rect: box(150, 130, 80, 12) },
    { page: 1, index: 2, type: 'Square', rect: box(400, 100, 100, 100), filled: true },
    { page: 1, index: 3, type: 'Text', rect: box(150, 130, 20, 20), replyTo: 1 },
    { page: 1, index: 4, type: 'Link', rect: box(0, 0, 600, 800) },
    { page: 2, index: 0, type: 'Circle', rect: box(100, 100, 200, 100) },
  ];
  check(hitAnnotation(spots, 1, 101, 150)?.index === 0 && hitAnnotation(spots, 1, 160, 135)?.index === 1 && hitAnnotation(spots, 1, 250, 180) === undefined && hitAnnotation(spots, 1, 450, 150)?.index === 2
    && hitAnnotation(spots, 2, 300, 150)?.index === 0 && hitAnnotation(spots, 2, 200, 150) === undefined && hitAnnotation(spots, 1, 20, 700) === undefined,
  'comments on the page: an outline is caught at its line, a filled shape anywhere, what lies inside an outline stays reachable; links and replies are never caught');
  const r1 = resizeBox(box(100, 100, 200, 100), 'se', 50, 20), r2 = resizeBox(box(100, 100, 200, 100), 'nw', 50, 20), r3 = resizeBox(box(100, 100, 200, 100), 'nw', 500, 500), r4 = resizeBox(box(100, 100, 200, 100), 'se', 100, 0, true);
  check(r1.width === 250 && r1.height === 120 && r1.x === 100 && r2.x === 150 && r2.y === 120 && r2.width === 150 && r2.height === 80 && r3.width === 6 && r3.x === 294 && r3.y === 194 && r4.width === 300 && r4.height === 150,
    'comments on the page: dragging a corner keeps the opposite corner in place, never turns the frame inside out, and keeps proportions when asked');
  check(!polygonCloses([[0, 0]], 0, 0) && polygonCloses([[0, 0], [50, 0], [50, 50]], 2, 2) && polygonCloses([[0, 0], [50, 0]], 51, 0) && !polygonCloses([[0, 0], [50, 0], [50, 50]], 20, 30)
    && movable('Text') && !movable('Highlight') && resizable('Stamp') && !resizable('Text'), 'comments on the page: a polygon ends at its first corner or on a second click; notes move, markup does not');
  const c = (index: number, o: Record<string, unknown> = {}) => ({ page: 1, index, type: 'Text', rect: box(0, index * 10, 20, 20), ...o });
  const th = commentThreads([c(0, { contents: 'ana' }), c(1, { replyTo: 0, contents: 'ikinci', modified: '2026-02-01T00:00:00Z' }), c(2, { replyTo: 0, contents: 'ilk', modified: '2026-01-01T00:00:00Z' }),
    c(3, { replyTo: 0, state: 'Accepted', author: 'A', modified: '2026-01-05T00:00:00Z' }), c(4, { replyTo: 0, state: 'Rejected', author: 'B', modified: '2026-03-01T00:00:00Z' }), c(5, { replyTo: 1, contents: 'yanıta yanıt', modified: '2026-04-01T00:00:00Z' }),
    c(6, { replyTo: 99, contents: 'sahipsiz' }), c(7, { contents: 'başka' }), c(8, { replyTo: 7, state: 'Completed', modified: '2026-01-01T00:00:00Z' }), c(9, { replyTo: 7, state: 'None', modified: '2026-02-01T00:00:00Z' })] as any);
  check(th.length === 3 && th[0].replies.map((r) => r.contents).join('|') === 'ilk|ikinci|yanıta yanıt' && th[0].status?.state === 'Rejected' && th[0].status.author === 'B' && th[1].contents === 'sahipsiz' && th[2].status === undefined,
    'comments list: replies stand under their comment oldest first, the status set last counts, "None" clears it, an orphaned reply stands alone');
  check(commentView(th, { ...DEFAULT_VIEW, text: 'yanıta' }, 'tr').length === 1 && commentView(th, { ...DEFAULT_VIEW, text: 'yok böyle' }, 'tr').length === 0, 'comments list: the text filter looks into the replies too');
}

/* ---- the field properties window: what it shows and what a change asks for */
{
  const { propsOf, changeArgs, namesOf } = await import('../src/field-props');
  const field: any = { name: 'form.toplam', type: 'text', value: '', readOnly: false, required: true, multiline: false, widgets: [], tooltip: 'Genel toplam',
    scripts: { format: { kind: 'number', decimals: 2, sep: 2, neg: 0, currency: ' ₺', prepend: false }, range: { min: 0 }, calc: { op: 'SUM', fields: ['ara toplam', 'kdv'] } } };
  const p = propsOf(field);
  check(p.kind === 'number' && p.separator === '1.234,56' && p.currency === ' ₺' && p.min === '0' && p.max === '' && p.calc === 'SUM' && p.calcFields === 'ara toplam, kdv' && p.tooltip === 'Genel toplam', 'field properties: the rules of a field fill the window');
  check(Object.keys(changeArgs(p, { ...p })).length === 0, 'field properties: nothing changed asks for nothing');
  const c = changeArgs(p, { ...p, name: 'genel', required: false, kind: 'date', pattern: '', min: '', calc: 'expr', expr: ' a + b ' });
  check(c.rename === 'genel' && c.required === false && JSON.stringify(c.format) === '{"kind":"date","pattern":"dd.mm.yyyy"}' && JSON.stringify(c.range) === '{}' && JSON.stringify(c.calc) === '{"expr":"a + b"}' && !('tooltip' in c), 'field properties: only what changed is sent, an emptied rule removes it');
  check(JSON.stringify(changeArgs(p, { ...p, calc: 'none' }).calc) === '{}' && JSON.stringify(changeArgs(p, { ...p, max: '99,5' }).range) === '{"min":0,"max":99.5}', 'field properties: a calculation is removed, a range takes a comma');
  check(namesOf('ara toplam, kdv;indirim').join('|') === 'ara toplam|kdv|indirim', 'field properties: field names may hold spaces');
  const other = propsOf({ ...field, scripts: { keystroke: { kind: 'mask', mask: '99999' } } });
  check(other.kind === 'other' && !('format' in changeArgs(other, { ...other, tooltip: 'x' })), 'field properties: a format the window does not edit is left alone');
  const choice = propsOf({ name: 'şehir', type: 'dropdown', value: null, options: ['İzmir', 'Ankara'], readOnly: false, required: false, widgets: [] } as any);
  check(JSON.stringify(changeArgs(choice, { ...choice, options: 'İzmir\n\n Bursa \n' }).options) === '["İzmir","Bursa"]', 'field properties: options are one per line');
}

/* ---- things on a page: the picture under a point, marked areas, the pages of a crop */
{
  const { imageAt, groupAreas, cropPages } = await import('../src/page-hit');
  const pics = [{ page: 1, index: 0, x: 0, y: 0, width: 600, height: 800 }, { page: 1, index: 1, x: 100, y: 100, width: 50, height: 50 }, { page: 2, index: 0, x: 100, y: 100, width: 50, height: 50 }];
  check(imageAt(pics, 1, 120, 120)?.index === 1 && imageAt(pics, 1, 300, 300)?.index === 0 && imageAt(pics, 2, 10, 10) === undefined, 'page pictures: the one on top is under the pointer');
  const box = (x: number) => ({ x, y: 0, width: 1, height: 1 });
  check(JSON.stringify(groupAreas([{ page: 3, rect: box(1) }, { page: 1, rect: box(2) }, { page: 3, rect: box(3) }]).map((g) => [g.page, g.rects.map((r) => r.x)])) === '[[1,[2]],[3,[1,3]]]', 'redaction marks: grouped by page, pages in order');
  check(cropPages('this', 4, '') === '4' && cropPages('all', 4, '') === 'all' && cropPages('range', 4, ' 1-3, 5 ') === '1-3,5' && cropPages('range', 4, 'abc') === undefined && cropPages('range', 4, '') === undefined, 'crop: this page, all pages or a typed range');
}

/* ---- measuring: lengths, areas, drawing scales */
{
  const m = await import('../src/measure-math');
  check(m.distance([0, 0], [3, 4]) === 5 && m.pathLength([[0, 0], [10, 0], [10, 10]]) === 20 && m.pathLength([[0, 0], [10, 0], [10, 10]], true) === 20 + Math.hypot(10, 10), 'measuring: distance and path length');
  check(m.polygonArea([[0, 0], [10, 0], [10, 10], [0, 10]]) === 100 && m.polygonArea([[0, 10], [10, 10], [10, 0], [0, 0]]) === 100 && m.polygonArea([[0, 0], [10, 0], [0, 10]]) === 50, 'measuring: area whichever way the corners go');
  check(m.parseScale('1:100') === 100 && m.parseScale(' 1 / 50 ') === 50 && m.parseScale('2:1') === 0.5 && m.parseScale('200') === 200 && m.parseScale('abc') === undefined && m.parseScale('1:0') === undefined && m.scaleText(100) === '1:100' && m.scaleText(0.5) === '2:1', 'measuring: drawing scales');
  // 72 pt = 25.4 mm on paper; at 1:100 that is 2.54 m
  check(m.realLength(72, 'mm', 1, 'tr') === '25,4 mm' && m.realLength(72, 'mm', 100, 'tr') === '2,54 m' && m.realLength(72, 'in', 1, 'en') === '1.00 in' && m.realLength(72, 'pt', 1, 'en') === '72 pt', 'measuring: lengths in the unit and at a scale');
  check(m.realArea(72 * 72, 'mm', 1, 'tr') === '6,5 cm²' && m.realArea(72 * 72, 'mm', 100, 'tr') === '6,45 m²' && m.realArea(72 * 72, 'in', 1, 'en') === '1.00 in²', 'measuring: areas');
  check(m.lineAngle([0, 0], [10, 0]) === 0 && Math.round(m.lineAngle([0, 0], [10, -10])) === 45 && Math.round(m.lineAngle([0, 0], [0, -10])) === 90, 'measuring: the angle of a line, up is positive');
}

/* ---- callout: the box of the words and where its arrow starts */
{
  const { calloutBox } = await import('../src/page-hit');
  const b = calloutBox('Buraya bakın', 12, 100, 100, 200, 160, 595, 842);
  check(b.x === 200 && b.y === 160 && b.from[0] === 200 && b.from[1] === 160 && b.width > 60 && b.height >= 19, 'callout: the box starts where the drag ended and the arrow leaves its nearest corner');
  const up = calloutBox('Not', 12, 300, 300, 250, 200, 595, 842);
  check(up.x + up.width === 250 && up.y + up.height === 200 && up.from[0] === 250 && up.from[1] === 200, 'callout: dragged up and left, the box grows away from the target');
  const edge = calloutBox('Çok uzun bir açıklama satırı burada duruyor', 12, 500, 800, 590, 840, 595, 842);
  check(edge.x + edge.width <= 591 && edge.y + edge.height <= 838 && edge.x >= 4, 'callout: the box stays on the page');
}

/* ---- poster printing: a page enlarged over several sheets */
{
  const { layoutSheets, posterGrid, cleanSettings } = await import('../src/print-plan');
  const A4 = { width: 595.28, height: 841.89 };
  const s = { ...cleanSettings({}), scale: 'poster' as const, percent: 200, margin: 5 };
  const sheets = layoutSheets([A4, A4], [1, 2], s);
  const [cols, rows] = posterGrid(sheets, 1);
  // 420 × 594 mm on A4 with 5 mm edges and a 10 mm shared strip: 3 across, 3 down
  check(sheets.length === 18 && cols === 3 && rows === 3 && sheets.every((x) => x.items.length === 1 && Math.abs(x.items[0].width - A4.width * 2) < 0.01), `poster: a page at 200 % takes ${cols} × ${rows} sheets`);
  const first = sheets[0].items[0], next = sheets[1].items[0], MM = 72 / 25.4;
  check(Math.abs(first.x - next.x - (200 - 10) * MM) < 0.01 && first.y === next.y && first.x > 0 && sheets[8].items[0].x + sheets[8].items[0].width < sheets[8].width, 'poster: neighbours share a 10 mm strip and the poster is centred on its sheets');
  check(layoutSheets([A4], [1], { ...s, percent: 100, margin: 0 }).length === 1 && cleanSettings({ scale: 'poster', percent: 5000 }).percent === 1000, 'poster: at 100 % without edges it is one sheet; the enlargement is capped');
}

/* ---- editing text in place: the changed part, and a chosen format */
{
  const { changedPart, editSteps, formatArgs, nextTri } = await import('../src/text-format');
  const cp = changedPart('Toplam tutar 1.250 TL', 'Toplam tutar 1.300 TL');
  check(cp.find === '1.250' && cp.replace === '1.300' && changedPart('a b a', 'a c a').find === 'b' && changedPart('ab ab', 'ab cd').find === 'ab ab', 'text edit: only the changed words are replaced, a repeated part takes the whole line');
  check(JSON.stringify(formatArgs({})) === '{}' && JSON.stringify(formatArgs({ font: 'Times', bold: false, italic: true, size: 14, color: '#ff0000', align: 'center' })) === '{"font":"Times","bold":false,"italic":true,"size":14,"color":"#ff0000","align":"center"}' && JSON.stringify(formatArgs({ size: 0.5, color: 'red', align: 'left' })) === '{}', 'text edit: only what was chosen is sent, and only valid values');
  check(nextTri(undefined) === true && nextTri(true) === false && nextTri(false) === undefined, 'text edit: bold and italic go round as-is, on, off');
  const lines = [{ text: 'Birinci satır', rect: { x: 50, y: 100, width: 80, height: 12 } }, { text: 'İkinci satır', rect: { x: 50, y: 114, width: 70, height: 12 } }];
  const plain = editSteps(lines, 'Birinci satır\nİkinci cümle', 2);
  check(plain.length === 1 && plain[0].args.find === 'satır' && plain[0].args.replace === 'cümle' && plain[0].args.pages === '2' && plain[0].args.limit === 1 && !('bold' in plain[0].args), 'text edit: an unchanged line is left alone and no format is sent without a choice');
  const bold = editSteps(lines, 'Birinci satır\nİkinci satır', 1, { bold: true, align: 'right' });
  check(bold.length === 2 && bold.every((s, i) => s.args.find === lines[i].text && s.args.replace === lines[i].text && s.args.bold === true && s.args.align === 'right'), 'text edit: a format alone writes every line again whole in that format');
  const more = editSteps(lines, 'Bir\nİki\nÜç dört', 1);
  check(more.length === 2 && more[1].args.replace === 'İki Üç dört' && editSteps(lines, 'Birinci satır', 1, { italic: true })[1].args.replace === '' && !('italic' in editSteps(lines, 'Birinci satır', 1, { italic: true })[1].args), 'text edit: extra lines join the last one; an emptied line is removed without a format');
}

/* ---- printing with a summary of the comments */
{
  const { localSummary, cleanSettings, layoutSheets } = await import('../src/print-plan');
  const md = '# Comments: a.pdf\n\n2 comment(s)\n\n## Page 3\n\n- **Highlight** Ali, 2026-12-24 10:00: bak\n    - Veli: tamam\n';
  const trMd = localSummary(md, true, (x) => (x === 'Highlight' ? 'Vurgu' : x));
  check(trMd.includes('# Yorumlar: a.pdf') && trMd.includes('\n2 yorum\n') && trMd.includes('## Sayfa 3') && trMd.includes('- **Vurgu** Ali, 2026-12-24 10:00: bak') && trMd.includes('    - Veli: tamam'), 'comment summary: headings and comment types in Turkish, the comments untouched');
  check(localSummary('1 comment(s)', false, (x) => x) === '1 comment' && localSummary(md, false, (x) => x).includes('2 comments'), 'comment summary: English counts read naturally');
  check(cleanSettings({ summary: true }).summary === true && cleanSettings({}).summary === false, 'comment summary: the setting is kept as a yes or no');
  const A4 = { width: 595.28, height: 841.89 };
  const sheets = layoutSheets([A4, A4, A4], [2, 3], { ...cleanSettings({}), perSheet: 1 });
  check(sheets.length === 2 && sheets[1].items[0].page === 3, 'comment summary: pages numbered past the document are laid out like any other');
}

/* ---- the offer to become the default PDF program */
{
  const { mayAsk, shouldOffer, ASK_AGAIN_AFTER } = await import('../src/default-ask');
  const base = { launches: 2, never: false, lastAsked: 0, now: 1e12, docOpen: false, windowOpen: false };
  check(mayAsk(base) && !mayAsk({ ...base, launches: 1 }) && !mayAsk({ ...base, never: true }), 'default: asked from the second start on, never after "do not ask again"');
  check(!mayAsk({ ...base, docOpen: true }) && !mayAsk({ ...base, windowOpen: true }), 'default: not while a document or a window is open');
  check(!mayAsk({ ...base, lastAsked: base.now - ASK_AGAIN_AFTER + 1 }) && mayAsk({ ...base, lastAsked: base.now - ASK_AGAIN_AFTER }), 'default: after "not now", not again for 30 days');
  const st = { kind: 'win-setup', supported: true, isDefault: false as boolean | null, how: 'settings' as const };
  check(shouldOffer(st) && !shouldOffer({ ...st, isDefault: true }) && !shouldOffer({ ...st, isDefault: null }) && !shouldOffer({ ...st, supported: false }) && !shouldOffer(undefined), 'default: offered only when another program is known to be the default');
}

server.closeAllConnections();
server.close();
console.log(failed ? `AI TEST FAILED (${failed})` : 'AI TEST PASSED');
process.exit(failed ? 1 : 0);
