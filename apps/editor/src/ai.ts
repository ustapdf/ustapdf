/* In-app AI assistant: the chosen model drives the same PDF tools as the MCP server, locally in the browser. */
import { AnthropicChat, anthropicStatus, isAnthropicAbort } from './ai-anthropic';
import { AiChat, AiError, CompletionsChat, ResponsesChat, ToolSpec } from './ai-chat';
import { recorded } from './recorder';
import { logged } from './activity';
import { availableTools, callTool, toolJsonSchema, type ReadScope, ToolResult } from '@ustapdf/core';
import { fitTools } from './ai-tools';
import { app, activeDoc } from './app';
import { ctx, files, ws } from './host';
import { lang, t, toolTitle } from './i18n';
import { fileBytes, h, pickFiles } from './ui';
import { askedCalls, PLAN_PROMPT, PLAN_SPEC, PLAN_TOOL, readPlan, refusal, type AskedCall, type PlanStep } from './ai-plan';

interface Provider {
  id: string;
  label: string;
  /** [model id, label]; the first is the default */
  models: [string, string][];
  /** the model name can be typed in (models are suggestions) */
  freeModel?: boolean;
  efforts: string[];
  /** where the key is kept (localStorage) */
  keyStore: string;
  keyHint: string;
  keyUrl?: string;
  /** API address; undefined: the user enters it */
  base?: string;
  chat(base: string, key: string): AiChat;
}
const PROVIDERS: Provider[] = [
  {
    id: 'anthropic', label: 'Anthropic (Claude)', base: 'https://api.anthropic.com', keyStore: 'ustapdf.apiKey', keyHint: 'sk-ant-…', keyUrl: 'console.anthropic.com',
    models: [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5']],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    chat: (_base, key) => new AnthropicChat(key),
  },
  {
    id: 'openai', label: 'OpenAI', base: 'https://api.openai.com/v1', keyStore: 'ustapdf.apiKey.openai', keyHint: 'sk-…', keyUrl: 'platform.openai.com', freeModel: true,
    models: [['gpt-6.2-sol', ''], ['gpt-6.3-astra', ''], ['gpt-6.1-terra', ''], ['gpt-6-luna', '']],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    chat: (base, key) => new ResponsesChat(base, key),
  },
  {
    id: 'gemini', label: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keyStore: 'ustapdf.apiKey.gemini', keyHint: 'AIza…', keyUrl: 'aistudio.google.com', freeModel: true,
    models: [['gemini-3.8-flash', ''], ['gemini-helium', ''], ['gemini-4-neon', ''], ['gemini-4-hydrogen', '']],
    efforts: ['low', 'medium', 'high'],
    chat: (base, key) => new CompletionsChat(base, key),
  },
  {
    id: 'compatible', label: lang === 'tr' ? 'OpenAI uyumlu (Ollama, LM Studio, OpenRouter)' : 'OpenAI-compatible (Ollama, LM Studio, OpenRouter)', keyStore: 'ustapdf.apiKey.compatible', keyHint: '', freeModel: true,
    models: [], efforts: [],
    chat: (base, key) => new CompletionsChat(base, key),
  },
];
/** Common base URLs; the page's Content-Security-Policy (index.html) allows these hosts and this computer only. */
const COMPATIBLE_URLS = ['http://localhost:11434/v1', 'http://localhost:1234/v1', 'https://openrouter.ai/api/v1'];
const allowedBase = (u: string) => {
  try { const x = new URL(u); return x.origin === 'https://openrouter.ai' || (x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname)); } catch { return false; }
};
/** For small (local) models: 132 tool descriptions fill their context and confuse them. */
const BASIC_TOOLS = new Set(['list_documents', 'undo', 'get_info', 'get_text', 'search_text', 'get_text_layout', 'render_page', 'merge_documents', 'extract_pages', 'delete_pages', 'rotate_pages', 'move_pages',
  'insert_blank_pages', 'add_text', 'replace_text', 'whiteout', 'add_watermark', 'add_page_numbers', 'highlight_text', 'add_note', 'list_form_fields', 'fill_form', 'find_sensitive_data', 'redact', 'ocr', 'export_text']);

const store = {
  provider: () => PROVIDERS.find((p) => p.id === localStorage.getItem('ustapdf.aiProvider')) ?? PROVIDERS[0],
  // Claude keeps the setting names it always had
  name: (p: Provider, what: string) => (p.id === 'anthropic' ? `ustapdf.${what}` : `ustapdf.${what}.${p.id}`),
  basicTools: () => localStorage.getItem('ustapdf.aiBasicTools') !== 'off',
  /** the assistant shows its steps and waits for a yes before it changes anything (ai-plan.ts) */
  planFirst: () => localStorage.getItem('ustapdf.aiPlan') !== 'off',
};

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

const EDITOR_TOOLS: ToolSpec[] = [{
  name: 'show_page',
  description: 'Scroll the editor to a page of the active document and optionally flash areas (PDF points, top-left origin) and show a short message there.',
  schema: {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1 },
      rects: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } }, required: ['x', 'y', 'width', 'height'] } },
      message: { type: 'string' },
      doc: { type: 'string', description: 'Document id or name; switches the editor to it' },
    },
    required: ['page'],
  },
}];

/** the conversation, and the provider settings it was started with */
let chatWith: { chat: AiChat; id: string } | undefined;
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

function toolSpecs(basic: boolean, plan = store.planFirst()): ToolSpec[] {
  const list = availableTools({ files: true, engine: true, ocr: true }).filter((tl) => !basic || BASIC_TOOLS.has(tl.name)).map((tl) => {
    const { $schema, ...schema } = toolJsonSchema(tl) as any;
    return { name: tl.name, description: tl.description, schema };
  });
  const all = [...list, ...EDITOR_TOOLS, ...(plan ? [PLAN_SPEC] : [])];
  // Claude takes them all; the OpenAI protocols stop at 128 tools
  return store.provider().id === 'anthropic' ? all : fitTools(all);
}

export function mountAi(): HTMLElement {
  const tr = lang === 'tr';
  const providerSel = h('select', {}, ...PROVIDERS.map((p) => h('option', { value: p.id, selected: store.provider() === p }, p.label))) as HTMLSelectElement;
  const settings = h('div', { style: { display: 'grid', gap: '6px' } });
  const hint = h('div', { style: { color: 'var(--muted)' } });
  let keyInput: HTMLInputElement;
  let baseInput: HTMLInputElement | undefined;
  let modelBox: HTMLInputElement | HTMLSelectElement;
  let effortSel: HTMLSelectElement | undefined;

  function drawSettings() {
    const p = store.provider();
    const keep = (el: HTMLInputElement | HTMLSelectElement, key: string) => { el.addEventListener('change', () => localStorage.setItem(key, el.value.trim())); return el; };
    keyInput = keep(h('input', { type: 'password', placeholder: p.keyHint || (tr ? 'yerel sunucuda gerekmez' : 'not needed for a local server'), value: localStorage.getItem(p.keyStore) ?? '', autocomplete: 'off' }) as HTMLInputElement, p.keyStore) as HTMLInputElement;
    const model = localStorage.getItem(store.name(p, 'model'));
    modelBox = keep(p.freeModel
      ? h('input', { type: 'text', list: 'ai-models', value: model ?? p.models[0]?.[0] ?? '', placeholder: tr ? 'model adı' : 'model name', autocomplete: 'off', spellcheck: false, style: { minWidth: '0', flex: '1' } }) as HTMLInputElement
      : h('select', {}, ...p.models.map(([id, label]) => h('option', { value: id, selected: model === id }, label))) as HTMLSelectElement, store.name(p, 'model'));
    const effort = localStorage.getItem(store.name(p, 'effort')) ?? 'medium';
    effortSel = p.efforts.length ? keep(h('select', { title: 'effort' }, ...p.efforts.map((e) => h('option', { value: e, selected: effort === e }, e))) as HTMLSelectElement, store.name(p, 'effort')) as HTMLSelectElement : undefined;
    baseInput = p.base ? undefined : keep(h('input', { type: 'url', list: 'ai-urls', value: localStorage.getItem('ustapdf.aiBaseUrl') ?? COMPATIBLE_URLS[0], autocomplete: 'off', spellcheck: false }) as HTMLInputElement, 'ustapdf.aiBaseUrl') as HTMLInputElement;
    baseInput?.addEventListener('change', drawHint);
    const col = { style: { display: 'grid', gap: '3px' } };
    settings.replaceChildren(
      ...(baseInput ? [h('label', col, tr ? 'Sunucu adresi (base URL)' : 'Server address (base URL)', baseInput, h('datalist', { id: 'ai-urls' }, ...COMPATIBLE_URLS.map((u) => h('option', { value: u }))))] : []),
      h('label', col, t.apiKey.replace('{provider}', p.id === 'anthropic' ? 'Anthropic' : p.id === 'compatible' ? '' : p.label).trim(), keyInput),
      h('div', { class: 'row' }, t.model, modelBox, ...(effortSel ? [effortSel] : []), ...(p.freeModel ? [h('datalist', { id: 'ai-models' }, ...p.models.map(([id]) => h('option', { value: id })))] : [])),
      ...(p.base ? [] : [h('label', {}, h('input', { type: 'checkbox', checked: store.basicTools(), onchange: (e: Event) => { localStorage.setItem('ustapdf.aiBasicTools', (e.target as HTMLInputElement).checked ? 'on' : 'off'); drawHint(); } }),
        tr ? ' Yalnızca temel araçlar (küçük ve yerel modeller için önerilir)' : ' Basic tools only (recommended for small and local models)')]),
    );
    drawHint();
  }

  function drawHint() {
    const p = store.provider();
    const base = p.base ?? baseInput?.value.trim() ?? '';
    let host = base;
    try { host = new URL(base).host; } catch { /* being typed */ }
    hint.replaceChildren(t.aiHint.replace('{n}', String(toolSpecs(!p.base && store.basicTools(), false).length - EDITOR_TOOLS.length)), ' ',
      tr ? `İstedikleriniz ve asistanın okudukları doğrudan ${host} adresine gönderilir. ` : `What you ask and what the assistant reads goes directly to ${host}. `,
      p.id !== 'anthropic' ? '' : tr
        ? 'Model bir isteği güvenlik nedeniyle reddederse, istek sunucu tarafında otomatik olarak uygun bir modelle yeniden denenir (fallback açık).'
        : 'If the model declines a request for safety reasons, the server automatically retries it on a suitable model (fallback is on).');
  }

  providerSel.addEventListener('change', () => { localStorage.setItem('ustapdf.aiProvider', providerSel.value); drawSettings(); });
  drawSettings();

  const planBox = h('label', { title: tr ? 'Asistan değişiklik yapan araçları çalıştırmadan önce adımlarını listeler; siz onaylamadan hiçbir şey değişmez.' : 'The assistant lists its steps before any tool that changes something runs; nothing changes until you approve.' },
    h('input', { type: 'checkbox', checked: store.planFirst(), onchange: (e: Event) => localStorage.setItem('ustapdf.aiPlan', (e.target as HTMLInputElement).checked ? 'on' : 'off') }),
    tr ? ' Değişiklikten önce planı göster ve onay iste' : ' Show the plan and ask before changing anything');
  const head = h('div', { class: 'aihead' },
    h('label', { class: 'row' }, tr ? 'Sağlayıcı' : 'Provider', providerSel),
    settings,
    scopeControls(),
    planBox,
    hint);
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
  const clearBtn = h('button', { onclick: () => { if (running) return; chatWith = undefined; chat.replaceChildren(); } }, t.clear);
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

  /** an open plan card waiting for its answer; stopping answers it with no */
  let answerPlan: ((yes: boolean) => void) | undefined;
  function stop() {
    stopRequested = true;
    answerPlan?.(false);
    running?.abort();
  }

  /** Show the steps, mark what cannot be taken back, and wait for yes or no. */
  function askPlan(steps: PlanStep[], summary: string): Promise<boolean> {
    const final = steps.some((s) => s.irreversible), writes = steps.some((s) => s.writes);
    const yes = h('button', { class: 'primary' }, tr ? 'Uygula' : 'Apply') as HTMLButtonElement;
    const no = h('button', {}, tr ? 'Vazgeç' : 'Cancel') as HTMLButtonElement;
    const state = h('span', { class: 'planstate' });
    const card = h('div', { class: 'msgb plan' },
      h('div', { class: 'plantitle' }, `📋 ${tr ? `Plan (${steps.length} adım)` : `Plan (${steps.length} step${steps.length === 1 ? '' : 's'})`}`),
      ...(summary ? [h('div', {}, summary)] : []),
      h('ol', {}, ...steps.map((s) => h('li', {},
        h('b', {}, toolTitle(s.tool, s.tool)), s.what ? ` — ${s.what}` : '',
        ...(s.irreversible ? [' ', h('span', { class: 'planmark final' }, tr ? 'geri alınamaz' : 'cannot be undone')] : []),
        ...(s.writes ? [' ', h('span', { class: 'planmark' }, tr ? 'dosyaya yazar' : 'writes a file')] : [])))),
      ...(final ? [h('div', { class: 'plannote' }, tr ? '"Geri alınamaz" adımlar içeriği kalıcı olarak siler: belge kaydedildikten sonra geri getirilemez (kaydedene kadar Ctrl+Z ile dönülebilir).' : 'Steps marked "cannot be undone" remove content for good: once the document is saved it cannot be brought back (until then Ctrl+Z still works).')] : []),
      ...(writes && !final ? [h('div', { class: 'plannote' }, tr ? 'Dosyaya yazan adımlar dışındaki her şey Ctrl+Z ile geri alınabilir.' : 'Everything except the steps that write a file can be undone with Ctrl+Z.')] : []),
      h('div', { class: 'row' }, yes, no, state));
    chat.append(card);
    chat.scrollTop = chat.scrollHeight;
    return new Promise((done) => {
      const answer = (ok: boolean) => {
        answerPlan = undefined;
        yes.remove();
        no.remove();
        state.textContent = ok ? (tr ? '✓ Onaylandı' : '✓ Approved') : (tr ? '✗ Vazgeçildi' : '✗ Cancelled');
        done(ok);
      };
      answerPlan = answer;
      yes.onclick = () => answer(true);
      no.onclick = () => answer(false);
    });
  }

  /** One call that writes a file, removes for good or signs: shown with its real arguments, and asked. */
  function askCall(calls: AskedCall[]): Promise<boolean> {
    const yes = h('button', { class: 'primary' }, tr ? 'İzin ver' : 'Allow') as HTMLButtonElement;
    const no = h('button', {}, tr ? 'Vazgeç' : 'Cancel') as HTMLButtonElement;
    const state = h('span', { class: 'planstate' });
    const card = h('div', { class: 'msgb plan' },
      h('div', { class: 'plantitle' }, tr ? '⚠ Yapay zekâ şunu yapmak istiyor' : '⚠ The assistant wants to do this'),
      ...calls.flatMap((c) => [
        h('div', {}, h('b', {}, toolTitle(c.tool, c.tool)),
          ...(c.irreversible ? [' ', h('span', { class: 'planmark final' }, tr ? 'geri alınamaz' : 'cannot be undone')] : []),
          ...(c.writes ? [' ', h('span', { class: 'planmark' }, tr ? 'dosyaya yazar' : 'writes a file')] : [])),
        h('pre', { class: 'planargs' }, c.args),
      ]),
      h('div', { class: 'row' }, yes, no, state));
    chat.append(card);
    chat.scrollTop = chat.scrollHeight;
    return new Promise((done) => {
      const answer = (ok: boolean) => {
        answerPlan = undefined;
        yes.remove();
        no.remove();
        state.textContent = ok ? (tr ? '✓ İzin verildi' : '✓ Allowed') : (tr ? '✗ Vazgeçildi' : '✗ Cancelled');
        done(ok);
      };
      answerPlan = answer;
      yes.onclick = () => answer(true);
      no.onclick = () => answer(false);
    });
  }

  async function send() {
    const text = input.value.trim();
    if (!text || running) return;
    const p = store.provider();
    const apiKey = keyInput.value.trim();
    const model = modelBox.value.trim();
    const base = (p.base ?? baseInput!.value.trim()).replace(/\/+$/, '');
    const need = (el: HTMLElement, msg: string) => { el.focus(); note(msg); };
    if (!apiKey && p.keyUrl) return need(keyInput, tr ? `Önce ${p.label} API anahtarınızı girin (${p.keyUrl}).` : `Enter your ${p.label} API key first (${p.keyUrl}).`);
    if (!p.base && !allowedBase(base)) return need(baseInput!, tr ? 'Bu adres kullanılamıyor. Güvenlik nedeniyle yalnızca bu bilgisayardaki sunuculara (http://localhost:…) ve openrouter.ai adresine bağlanılabilir.' : 'This address cannot be used. For safety, only servers on this computer (http://localhost:…) and openrouter.ai are allowed.');
    if (!model) return need(modelBox, tr ? 'Önce model adını yazın.' : 'Enter the model name first.');
    localStorage.setItem(p.keyStore, apiKey);
    // each provider has its own conversation format: another provider, address or key starts a new one
    const id = [p.id, base, apiKey].join('\n');
    if (chatWith?.id !== id) {
      if (chatWith) note(tr ? 'Sağlayıcı ayarı değişti: yeni konuşma başladı.' : 'The provider settings changed: a new conversation started.');
      chatWith = { id, chat: p.chat(base, apiKey) };
    }
    const conv = chatWith.chat;
    input.value = '';
    bubble('user', text);
    conv.user(`<editor_state>\n${editorState()}\n</editor_state>\n\n${text}`);
    const abort = new AbortController();
    running = abort;
    stopRequested = false;
    sendBtn.textContent = t.stop;
    const planFirst = store.planFirst();
    const tools = toolSpecs(!p.base && store.basicTools(), planFirst);
    const system = planFirst ? SYSTEM + PLAN_PROMPT : SYSTEM;
    let approved: Set<string> | undefined; // the tools of the plan the user said yes to, for this request
    const effort = effortSel?.value;
    try {
      for (let turn = 0; turn < 60 && !stopRequested; turn++) {
        let textBubble: HTMLElement | undefined;
        const { stop: why, calls } = await conv.turn({
          model, effort, system, tools, signal: abort.signal,
          onText: (delta) => {
            textBubble ??= bubble('assistant');
            textBubble.textContent += delta;
            chat.scrollTop = chat.scrollHeight;
          },
        });
        if (why === 'refusal') {
          note(tr ? 'Model bu isteği yanıtlamayı reddetti.' : 'The model declined this request.');
          break;
        }
        if (why === 'length') {
          note(tr ? 'Yanıt uzunluk sınırına ulaştı.' : 'The reply hit the length limit.');
          break;
        }
        if (why === 'again') continue;
        if (why !== 'tools') break;

        const results: { call: (typeof calls)[number]; result: ToolResult }[] = [];
        for (const block of calls) {
          if (stopRequested) {
            results.push({ call: block, result: { text: 'Stopped by the user.', isError: true } });
            continue;
          }
          if (block.name === PLAN_TOOL && planFirst && !block.invalid) {
            const plan = readPlan(block.input);
            if ('error' in plan) { results.push({ call: block, result: { text: plan.error, isError: true } }); continue; }
            const ok = await askPlan(plan.steps, plan.summary);
            if (ok) approved = new Set([...(approved ?? []), ...plan.steps.map((s) => s.tool)]);
            results.push({ call: block, result: ok
              ? { text: 'The user approved the plan. Carry it out now, step by step, exactly as listed, then report briefly what changed.' }
              : { text: 'The user declined the plan. Change nothing. Ask briefly what they would like instead.', isError: true } });
            continue;
          }
          const tb = bubble('tool', `⚙ ${toolTitle(block.name, block.name)}…`);
          let r: ToolResult;
          const held = planFirst && !block.invalid ? refusal(block.name, block.input, approved) : undefined;
          const asked = block.invalid || held ? [] : askedCalls(block.name, block.input);
          if (block.invalid) r = { text: block.invalid, isError: true };
          else if (held) r = { text: held, isError: true };
          else if (asked.length && !(await askCall(asked))) r = { text: 'Not done: the user was shown this call and said no. Change nothing; ask briefly what they would like instead.', isError: true };
          else if (block.name === 'show_page') {
            const a = block.input as any;
            try {
              if (a.doc) ws.activate(a.doc, 'ui');
              app.refreshViewer();
              setTimeout(() => app.goto(Number(a.page), a.rects, a.message), 150);
              r = { text: `Showing page ${a.page}` };
            } catch (e: any) {
              r = { text: e?.message ?? String(e), isError: true };
            }
          } else {
            r = await recorded(block.name, block.input, () => logged('ai', block.name, block.input, () => callTool(block.name, block.input, { ...ctx, readScope: readScope(), ownTsaOnly: true })));
          }
          tb.textContent = `${r.isError ? '✗' : '✓'} ${toolTitle(block.name, block.name)} — ${r.text.split('\n')[0].slice(0, 160)}`;
          tb.classList.toggle('err', !!r.isError);
          for (const img of r.images ?? []) tb.append(h('img', { src: URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mimeType })) }));
          results.push({ call: block, result: r });
        }
        conv.results(results);
      }
    } catch (e: any) {
      if (stopRequested || e?.name === 'AbortError' || isAnthropicAbort(e)) {
        note(tr ? 'Durduruldu.' : 'Stopped.');
        conv.repair();
      } else {
        const status = anthropicStatus(e) ?? (e instanceof AiError && e.status ? ` (${e.status})` : '');
        const offline = !p.base && e instanceof TypeError ? (tr ? ` — ${base} adresine ulaşılamadı. Sunucu çalışıyor mu, tarayıcıdan gelen isteklere (CORS) izin veriyor mu?` : ` — could not reach ${base}. Is the server running, and does it allow requests from a browser (CORS)?`) : '';
        bubble('tool err', `${t.error}${status}: ${e?.error?.error?.message ?? e?.message ?? String(e)}${offline}`);
        conv.repair();
      }
    } finally {
      running = undefined;
      sendBtn.textContent = t.send;
    }
  }

  return root;
}
