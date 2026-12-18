/* In-app AI assistant: Claude drives the same PDF tools as the MCP server, locally in the browser. */
import Anthropic from '@anthropic-ai/sdk';
import { recorded } from './recorder';
import { logged } from './activity';
import { availableTools, callTool, toBase64, toolJsonSchema, type ReadScope, ToolResult } from '@ustapdf/core';
import { app, activeDoc } from './app';
import { ctx, files, ws } from './host';
import { lang, t, toolTitle } from './i18n';
import { fileBytes, h, pickFiles } from './ui';

const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5'],
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const SYSTEM = `You are the assistant built into UstaPDF, a PDF editor. The user sees the open documents in the editor while you work; every change you make with the tools appears there immediately and can be undone by the user (Ctrl+Z) or with the undo tool.

How to work:
- Act with the tools instead of describing what the user could do. Do the whole task, then report briefly what changed.
- Coordinates are PDF points with the origin at the TOP-LEFT of the page as displayed (y grows downward). Before placing anything, look: use render_page (grid=true to read positions), get_text_layout or search_text. After visual edits, check the result with render_page when placement matters.
- The editor state (open documents, active document, current page, selected pages, selected text) is given at the start of each user message. "This page", "the selection", "these pages" refer to it.
- Use show_page to scroll the user's view to what you are talking about (and to flash areas).
- Redaction is permanent and destroys the text underneath; whiteout is only cosmetic. When the user asks to hide personal data, use redact and verify with search_text afterwards.
- Files the user attached are available to path parameters by their file name. Writing a path (save_pdf, export_*) downloads the file for the user.
- Prefer one run_pipeline call for many small edits to the same document.
- Answer in the user's language. Be concise.`;

const EDITOR_TOOLS = [{
  name: 'show_page',
  description: 'Scroll the editor to a page of the active document and optionally flash areas (PDF points, top-left origin) and show a short message there.',
  input_schema: {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1 },
      rects: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } }, required: ['x', 'y', 'width', 'height'] } },
      message: { type: 'string' },
      doc: { type: 'string', description: 'Document id or name; switches the editor to it' },
    },
    required: ['page'],
  },
  eager_input_streaming: true,
}];

let history: any[] = [];
let running: { abort(): void } | undefined;
let stopRequested = false;

function editorState(): string {
  const docs = ws.list();
  if (!docs.length) return 'No document is open.';
  const d = activeDoc()!;
  const lines = [
    `Open documents: ${docs.map((x) => `"${x.name}" [${x.id}] ${x.pageCount} pages${x.dirty ? ' (unsaved)' : ''}`).join('; ')}`,
    `Active: "${d.name}" [${d.id}], viewing page ${app.page} of ${d.pageCount}`,
  ];
  if (app.selPages.size) lines.push(`Selected pages: ${[...app.selPages].sort((a, b) => a - b).join(',')}`);
  if (app.selection?.text) lines.push(`Selected text on page ${app.selection.page}: "${app.selection.text.slice(0, 1500)}" at ${JSON.stringify(app.selection.rects.slice(0, 20))}`);
  const att = [...files.files.keys()];
  if (att.length) lines.push(`Attached files: ${att.join(', ')}`);
  const sc = readScope();
  if (sc) lines.push(`The user limits what you may read: ${sc.pages ? `pages ${sc.pages} only` : 'all pages'}${sc.images === false ? ', no page images' : ''}${sc.maxPages ? `, at most ${sc.maxPages} pages per call` : ''}. Tools refuse anything else; ask the user if you need more.`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ what the assistant may read (#12) */

const SCOPE_KEY = 'ustapdf.aiScope';
type ScopeSetting = { pages: 'all' | 'current' | 'selected'; images: boolean; maxPages: number };
function scopeSetting(): ScopeSetting {
  try { return { pages: 'all', images: true, maxPages: 0, ...JSON.parse(localStorage.getItem(SCOPE_KEY) ?? '{}') }; } catch { return { pages: 'all', images: true, maxPages: 0 }; }
}
/** The limit for the next tool call, from the setting and the current page / selection. */
function readScope(): ReadScope | undefined {
  const s = scopeSetting();
  const pages = s.pages === 'current' ? String(app.page) : s.pages === 'selected' ? ([...app.selPages].sort((a, b) => a - b).join(',') || String(app.page)) : undefined;
  if (!pages && s.images && !s.maxPages) return undefined;
  return { pages, images: s.images, maxPages: s.maxPages || undefined };
}

function scopeControls(): HTMLElement {
  const s = scopeSetting();
  const save = (x: Partial<ScopeSetting>) => localStorage.setItem(SCOPE_KEY, JSON.stringify({ ...scopeSetting(), ...x }));
  const tr = lang === 'tr';
  const pagesSel = h('select', { onchange: (e: Event) => save({ pages: (e.target as HTMLSelectElement).value as ScopeSetting['pages'] }) },
    ...([['all', tr ? 'tüm sayfaları' : 'all pages'], ['current', tr ? 'yalnızca görüntülenen sayfayı' : 'only the page in view'], ['selected', tr ? 'yalnızca seçili sayfaları' : 'only the selected pages']] as const)
      .map(([v, l]) => h('option', { value: v, selected: s.pages === v }, l)));
  const images = h('input', { type: 'checkbox', checked: s.images, onchange: (e: Event) => save({ images: (e.target as HTMLInputElement).checked }) });
  const max = h('input', { type: 'number', min: 0, value: s.maxPages || '', placeholder: '∞', style: { width: '56px' }, onchange: (e: Event) => save({ maxPages: Math.max(0, Number((e.target as HTMLInputElement).value) || 0) }) });
  return h('details', { class: 'aiscope' },
    h('summary', {}, tr ? 'Yapay zekâ neyi okuyabilir?' : 'What may the AI read?'),
    h('div', { style: { display: 'grid', gap: '4px', marginTop: '4px' } },
      h('label', {}, tr ? 'Okuyabileceği: ' : 'It may read ', pagesSel),
      h('label', {}, images, tr ? ' Sayfa görüntüleri gönderilebilir' : ' Page images may be sent'),
      h('label', {}, tr ? 'Bir seferde en fazla ' : 'At most ', max, tr ? ' sayfa (boş: sınırsız)' : ' pages per call (empty: no limit)'),
      h('span', { class: 'muted', style: { fontSize: '12px' } }, tr ? 'Gönderilen her şey Günlük sekmesinde görünür.' : 'Everything that was sent is listed in the Log tab.')));
}

function toolsParam() {
  const list = availableTools({ files: true, engine: true, ocr: true }).map((tl) => {
    const { $schema, ...schema } = toolJsonSchema(tl) as any;
    return { name: tl.name, description: tl.description, input_schema: { type: 'object', ...schema }, eager_input_streaming: true };
  });
  return [...list, ...EDITOR_TOOLS];
}

function toolResultContent(r: ToolResult): any[] {
  const content: any[] = [{ type: 'text', text: r.text || (r.isError ? 'Error' : 'OK') }];
  for (const img of r.images ?? []) content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: toBase64(img.data) } });
  return content;
}

export function mountAi(): HTMLElement {
  const keyInput = h('input', { type: 'password', placeholder: 'sk-ant-…', value: localStorage.getItem('ustapdf.apiKey') ?? '', autocomplete: 'off' }) as HTMLInputElement;
  keyInput.addEventListener('change', () => localStorage.setItem('ustapdf.apiKey', keyInput.value.trim()));
  const modelSel = h('select', {}, ...MODELS.map(([id, label]) => h('option', { value: id, selected: localStorage.getItem('ustapdf.model') === id }, label))) as HTMLSelectElement;
  modelSel.addEventListener('change', () => localStorage.setItem('ustapdf.model', modelSel.value));
  const effortSel = h('select', { title: 'effort' }, ...EFFORTS.map((e) => h('option', { value: e, selected: (localStorage.getItem('ustapdf.effort') ?? 'medium') === e }, e))) as HTMLSelectElement;
  effortSel.addEventListener('change', () => localStorage.setItem('ustapdf.effort', effortSel.value));

  const head = h('div', { class: 'aihead' },
    h('label', { style: { display: 'grid', gap: '3px' } }, t.apiKey, keyInput),
    h('div', { class: 'row' }, t.model, modelSel, effortSel),
    scopeControls(),
    h('div', { style: { color: 'var(--muted)' } }, t.aiHint.replace('{n}', String(availableTools({ files: true, engine: true, ocr: true }).length)), ' ',
      lang === 'tr'
        ? 'Model bir isteği güvenlik nedeniyle reddederse, istek sunucu tarafında otomatik olarak uygun bir modelle yeniden denenir (fallback açık).'
        : 'If the model declines a request for safety reasons, the server automatically retries it on a suitable model (fallback is on).'));
  const chat = h('div', { class: 'chat' });
  const input = h('textarea', { placeholder: t.aiPlaceholder }) as HTMLTextAreaElement;
  const sendBtn = h('button', { class: 'primary' }, t.send) as HTMLButtonElement;
  const chips = h('div', { class: 'chips' }, ...(lang === 'tr'
    ? ['Bu belgeyi özetle', 'Kişisel verileri bul ve karart', 'Sayfa numarası ekle', 'Formu doldurmama yardım et', 'Başlıklardan yer imi oluştur', 'Taranmış sayfaları aranabilir yap']
    : ['Summarize this document', 'Find and redact personal data', 'Add page numbers', 'Help me fill the form', 'Build bookmarks from headings', 'Make scanned pages searchable'])
    .map((c) => h('button', { onclick: () => { input.value = c; void send(); } }, c)));
  const attach = h('button', {
    title: lang === 'tr' ? 'Dosya ekle (resim, PDF, 3B model…)' : 'Attach files (images, PDFs, 3D models…)',
    onclick: async () => {
      for (const f of await pickFiles('*/*', true)) {
        files.add(f.name, await fileBytes(f));
        note(`📎 ${f.name}`);
      }
    },
  }, '📎');
  const clearBtn = h('button', { onclick: () => { if (running) return; history = []; chat.replaceChildren(); } }, t.clear);
  const box = h('div', { class: 'aiinput' }, chips, input, h('div', { class: 'row' }, attach, clearBtn, h('span', { class: 'spacer' }), sendBtn));
  const root = h('div', { style: { display: 'contents' } }, head, chat, box);

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
    e.stopPropagation();
  });
  sendBtn.addEventListener('click', () => (running ? stop() : void send()));

  function bubble(cls: string, text = '') {
    const b = h('div', { class: `msgb ${cls}` }, text);
    chat.append(b);
    chat.scrollTop = chat.scrollHeight;
    return b;
  }
  function note(text: string) { return bubble('note', text); }

  function stop() {
    stopRequested = true;
    running?.abort();
  }

  async function send() {
    const text = input.value.trim();
    if (!text || running) return;
    const apiKey = keyInput.value.trim();
    if (!apiKey) {
      keyInput.focus();
      note(lang === 'tr' ? 'Önce Anthropic API anahtarınızı girin (console.anthropic.com).' : 'Enter your Anthropic API key first (console.anthropic.com).');
      return;
    }
    localStorage.setItem('ustapdf.apiKey', apiKey);
    input.value = '';
    bubble('user', text);
    history.push({ role: 'user', content: [{ type: 'text', text: `<editor_state>\n${editorState()}\n</editor_state>\n\n${text}` }] });
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    stopRequested = false;
    sendBtn.textContent = t.stop;
    const tools = toolsParam();
    try {
      for (let turn = 0; turn < 60 && !stopRequested; turn++) {
        let textBubble: HTMLElement | undefined;
        const stream = client.beta.messages.stream({
          model: modelSel.value,
          max_tokens: 64000,
          thinking: { type: 'adaptive' },
          output_config: { effort: effortSel.value as any },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
          tools: tools as any,
          messages: history,
        } as any);
        running = stream;
        stream.on('text', (delta: string) => {
          textBubble ??= bubble('assistant');
          textBubble.textContent += delta;
          chat.scrollTop = chat.scrollHeight;
        });
        const msg: any = await stream.finalMessage();
        history.push({ role: 'assistant', content: msg.content });

        if (msg.stop_reason === 'refusal') {
          note(lang === 'tr' ? 'Model bu isteği yanıtlamayı reddetti.' : 'The model declined this request.');
          break;
        }
        if (msg.stop_reason === 'max_tokens') {
          note(lang === 'tr' ? 'Yanıt uzunluk sınırına ulaştı.' : 'The reply hit the length limit.');
          // a tool call cut off mid-input must not run
          history.pop();
          history.push({ role: 'assistant', content: msg.content.filter((b: any) => b.type !== 'tool_use') });
          if (!history.at(-1).content.length) history.pop();
          break;
        }
        if (msg.stop_reason === 'pause_turn') continue;
        if (msg.stop_reason !== 'tool_use') break;

        const results: any[] = [];
        for (const block of msg.content) {
          if (block.type !== 'tool_use') continue;
          if (stopRequested) {
            results.push({ type: 'tool_result', tool_use_id: block.id, content: 'Stopped by the user.', is_error: true });
            continue;
          }
          const tb = bubble('tool', `⚙ ${toolTitle(block.name, block.name)}…`);
          let r: ToolResult;
          if (block.name === 'show_page') {
            const a = block.input ?? {};
            try {
              if (a.doc) ws.activate(a.doc, 'ui');
              app.refreshViewer();
              setTimeout(() => app.goto(Number(a.page), a.rects, a.message), 150);
              r = { text: `Showing page ${a.page}` };
            } catch (e: any) {
              r = { text: e?.message ?? String(e), isError: true };
            }
          } else {
            r = await recorded(block.name, (block.input ?? {}) as Record<string, unknown>, () => logged('ai', block.name, (block.input ?? {}) as Record<string, unknown>, () => callTool(block.name, block.input ?? {}, { ...ctx, readScope: readScope() })));
          }
          tb.textContent = `${r.isError ? '✗' : '✓'} ${toolTitle(block.name, block.name)} — ${r.text.split('\n')[0].slice(0, 160)}`;
          tb.classList.toggle('err', !!r.isError);
          for (const img of r.images ?? []) tb.append(h('img', { src: URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mimeType })) }));
          results.push({ type: 'tool_result', tool_use_id: block.id, content: toolResultContent(r), ...(r.isError ? { is_error: true } : {}) });
        }
        history.push({ role: 'user', content: results });
      }
    } catch (e: any) {
      if (stopRequested || e?.name === 'AbortError' || e instanceof Anthropic.APIUserAbortError) {
        note(lang === 'tr' ? 'Durduruldu.' : 'Stopped.');
        repairHistory();
      } else {
        const status = e instanceof Anthropic.APIError ? ` (${e.status ?? ''})` : '';
        bubble('tool err', `${t.error}${status}: ${e?.error?.error?.message ?? e?.message ?? String(e)}`);
        repairHistory();
      }
    } finally {
      running = undefined;
      sendBtn.textContent = t.send;
    }
  }

  return root;
}

/** After an interruption, make the history valid again: every tool_use needs a tool_result. */
function repairHistory() {
  const last = history.at(-1);
  if (last?.role === 'assistant' && last.content.some((b: any) => b.type === 'tool_use')) {
    history.push({ role: 'user', content: last.content.filter((b: any) => b.type === 'tool_use').map((b: any) => ({ type: 'tool_result', tool_use_id: b.id, content: 'Interrupted by the user.', is_error: true })) });
    history.push({ role: 'assistant', content: [{ type: 'text', text: '(interrupted)' }] });
  } else if (last?.role === 'user') {
    history.push({ role: 'assistant', content: [{ type: 'text', text: '(interrupted)' }] });
  }
}
