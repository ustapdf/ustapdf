/* Top toolbar: category tabs, then that category's drawing tools and commands. */
import { availableTools, ToolDef } from '@ustapdf/core';
import { app, activeDoc, desktop, ToolName } from './app';
import { pageBox, percent, setPercent, zoomSelect } from './controls';
import { ctx } from './host';
import { files } from './host';
import { toolHelp } from './toolhelp';
import { categoryTitles, lang, t, toolDescription, toolTitle } from './i18n';
import { buildForm, showPanel } from './panels';
import { showLeft } from './leftbar';
import { aids, clearGuides, hasGuides, toggleAid } from './rulers';
import { LAYOUTS } from './status';
import { deleteSelected, pagesArg } from './thumbs';
import { fileBytes, h, icon, ICONS, modal, pickFiles, run, toast } from './ui';
import { applyFit, canGo, goView, setLayout, setZoom, stepPage, turnView } from './viewer';
import { canRead, reading, toggleReading } from './speak';
import { layersDialog } from './page-extras';
import { sayDone } from './say';
import { exportWord, scanDialog, webToPdfDialog } from './tasks';
import { tagsDialog } from './tags-panel';
import { splitOn, toggleSplit } from './split';

type Cat = 'view' | 'edit' | 'comment' | 'pages' | 'forms' | 'protect' | 'convert' | 'model3d';
/** big: a tall button with the label under its icon; on: shown pressed; off: disabled */
type Item = { big?: boolean } & (
  | { mode: ToolName }
  | { act: string; label: string; icon?: string; run: () => unknown; on?: () => boolean; off?: () => boolean; tip?: string }
  | { tool: string }
  | { node: () => HTMLElement });
interface Group { title: string; items: Item[] }

const sel = () => pagesArg();
const none = () => !activeDoc();
const count = () => activeDoc()?.pageCount ?? 0;
const pointers: Group = { title: t.g_tools, items: [{ mode: 'select', big: true }, { mode: 'hand', big: true }] };

const pageJump = (ic: string, title: string, page: () => number) => h('button', { class: 'sbtn', title, 'aria-label': title, onclick: () => { if (activeDoc()) app.goto(page()); } }, icon(ic));

/** One page box and one zoom list for the View tab, kept across redraws of the ribbon. */
let viewPage: HTMLElement | undefined;
let viewZoom: HTMLElement | undefined;

const CATS: Record<Cat, Group[]> = {
  view: [
    pointers,
    { title: t.g_go, items: [
      { node: () => viewPage ??= h('div', { class: 'rpage' }, pageJump('first', t.firstPage, () => 1), pageBox(), pageJump('last', t.lastPage, () => count())) },
      { act: 'prev', label: t.prevPage, icon: 'prev', run: () => stepPage(-1), off: () => app.page <= 1 },
      { act: 'next', label: t.nextPage, icon: 'next', run: () => stepPage(1), off: () => app.page >= count() },
      { act: 'back', label: t.prevView, tip: 'Alt+←', icon: 'back', run: () => goView(-1), off: () => !canGo(-1) },
      { act: 'fwd', label: t.nextView, tip: 'Alt+→', icon: 'fwd', run: () => goView(1), off: () => !canGo(1) },
    ] },
    { title: t.g_zoom, items: [
      { act: 'actual', label: t.actualSize, tip: 'Ctrl+1', icon: 'actual', big: true, run: () => setPercent(100), on: () => !app.fit && percent() === 100, off: none },
      { act: 'fitw', label: t.fitWidth, tip: 'Ctrl+2', icon: 'fitWidth', run: () => applyFit('width'), on: () => app.fit === 'width', off: none },
      { act: 'fitp', label: t.fitPage, tip: 'Ctrl+0', icon: 'fitPage', run: () => applyFit('page'), on: () => app.fit === 'page', off: none },
      { node: () => viewZoom ??= zoomSelect() },
      { act: 'zin', label: t.zoomIn, tip: 'Ctrl +', icon: 'zoomIn', run: () => setZoom(app.zoom * 1.2), off: none },
      { act: 'zout', label: t.zoomOut, tip: 'Ctrl −', icon: 'zoomOut', run: () => setZoom(app.zoom / 1.2), off: none },
    ] },
    { title: t.g_layout, items: [
      { act: 'turnl', label: t.turnViewL, icon: 'rotl', big: true, tip: t.turnViewTip, run: () => turnView(-90), on: () => app.viewRot === 270, off: none },
      { act: 'turnr', label: t.turnViewR, icon: 'rotr', big: true, tip: t.turnViewTip, run: () => turnView(90), on: () => app.viewRot === 90 || app.viewRot === 180, off: none },
      ...LAYOUTS.map(([k, ic, label]) => ({ act: k, label, icon: ic, run: () => setLayout(k), on: () => app.layout === k })),
    ] },
    { title: t.g_show, items: [
      { act: 'ruler', label: t.ruler, icon: 'ruler', run: () => toggleAid('ruler'), on: () => aids.ruler },
      { act: 'grid', label: t.grid, tip: t.gridTip, icon: 'grid', run: () => toggleAid('grid'), on: () => aids.grid },
      { act: 'guides', label: t.guides, tip: t.rulerTip, icon: 'guides', run: () => toggleAid('guides'), on: () => aids.guides },
      { act: 'snap', label: t.snap, tip: t.snapTip, icon: 'snap', run: () => toggleAid('snap'), on: () => aids.snap },
      { act: 'noguides', label: t.clearGuides, icon: 'trash', run: () => clearGuides(), off: () => !hasGuides() },
    ] },
    { title: lang === 'tr' ? 'Ölçme' : 'Measure', items: [{ mode: 'measure', big: true }, { mode: 'area' }] },
    ...(canRead() ? [{ title: t.g_read, items: [
      { act: 'read', label: t.readAloud, tip: t.readTip, icon: 'speak', big: true, run: () => toggleReading(), on: () => reading(), off: none },
    ] } as Group] : []),
    { title: t.g_window, items: [
      { act: 'full', label: t.fullScreen, icon: 'full', big: true, run: () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()) },
      { act: 'split', label: lang === 'tr' ? 'Bölünmüş görünüm' : 'Split view', icon: 'split', run: () => toggleSplit(), on: () => splitOn() },
      { act: 'layers', label: lang === 'tr' ? 'Katmanlar' : 'Layers', icon: 'layers', run: () => { void layersDialog(); } },
    ] },
  ],
  edit: [
    pointers,
    { title: t.g_text, items: [{ mode: 'text', big: true }, { mode: 'edittext', big: true }, { tool: 'replace_text' }, { mode: 'whiteout' }] },
    { title: t.g_insert, items: [{ mode: 'image', big: true }, { mode: 'signature', big: true }, { mode: 'initials' }, { tool: 'add_qr_code' }, { tool: 'add_attachment' }] },
    { title: t.g_links, items: [{ mode: 'link' }, { tool: 'link_toc' }] },
    { title: t.g_marks, items: [{ tool: 'add_watermark' }, { tool: 'add_header_footer' }, { tool: 'add_page_numbers' }] },
  ],
  comment: [
    pointers,
    { title: t.g_markup, items: [{ mode: 'highlight', big: true }, { mode: 'underline' }, { mode: 'strike' }, { mode: 'squiggly' }] },
    { title: t.g_notes, items: [{ mode: 'note', big: true }, { mode: 'stamp', big: true }, { mode: 'textbox' }, { mode: 'caret' }] },
    { title: t.g_draw, items: [{ mode: 'pen', big: true }, { mode: 'rect' }, { mode: 'ellipse' }, { mode: 'eraser' }, { mode: 'arrow' }, { mode: 'line' }, { mode: 'cloud' }, { mode: 'polygon' }, { mode: 'callout' }] },
    { title: t.g_manage, items: [{ tool: 'remove_annotations' }, { tool: 'flatten' }] },
  ],
  pages: [
    { title: t.g_rotate, items: [
      { act: 'rotl', label: t.rotateL, icon: 'rotl', run: () => run('rotate_pages', { pages: sel(), angle: -90 }, { quiet: true }) },
      { act: 'rotr', label: t.rotateR, icon: 'rotr', run: () => run('rotate_pages', { pages: sel(), angle: 90 }, { quiet: true }) },
      { tool: 'auto_rotate' }, { tool: 'deskew' },
    ] },
    { title: t.pages, items: [
      {
        act: 'ins', label: t.insertPdf, icon: 'insert', big: true, run: async () => {
          const [f] = await pickFiles('application/pdf,.pdf');
          if (!f) return;
          files.add(f.name, await fileBytes(f));
          await run('insert_pdf', { source: f.name, after: app.page });
          files.drop(f.name);
        },
      },
      { act: 'blank', label: t.insertBlank, icon: 'plus', run: () => run('insert_blank_pages', { after: app.page }, { quiet: true }) },
      { act: 'dup', label: t.duplicate, icon: 'copy', run: () => run('duplicate_pages', { pages: sel() }, { quiet: true }) },
      { act: 'ext', label: t.extract, icon: 'extract', run: () => run('extract_pages', { pages: sel() }) },
      { act: 'del', label: t.del, icon: 'trash', run: () => deleteSelected() },
      { tool: 'remove_blank_pages' }, { tool: 'reverse_pages' },
    ] },
    { title: t.g_combine, items: [{ tool: 'merge_documents', big: true }, { tool: 'split_document', big: true }, { tool: 'overlay_pdf' },
      { act: 'compare', label: t.taskCompare, icon: 'lTwo', run: () => { document.dispatchEvent(new CustomEvent('ustapdf:task', { detail: 'compare' })); }, off: () => false } as Item] },
    { title: t.g_size, items: [{ mode: 'crop' }, { tool: 'crop_pages' }, { tool: 'resize_pages' }, { tool: 'n_up' }, { tool: 'booklet' }] },
  ],
  forms: [
    { title: t.g_fill, items: [{ act: 'fill', label: t.fillForm, icon: 'form', big: true, run: () => { showPanel('form'); onShowTools(); } }] },
    { title: t.g_fillSign, items: [{ mode: 'check', big: true }, { mode: 'cross' }, { mode: 'dot' }, { mode: 'text' }, { mode: 'signature' }, { mode: 'initials' }] },
    { title: t.g_fields, items: [{ mode: 'field', big: true }, { tool: 'detect_form_fields', big: true }, { tool: 'create_form_field' }, { tool: 'list_form_fields' }, { tool: 'flatten' }] },
  ],
  protect: [
    { title: t.g_redact, items: [{ mode: 'redact', big: true }, { tool: 'find_sensitive_data' }, { tool: 'redact' }] },
    { title: t.g_security, items: [{ tool: 'encrypt_pdf', big: true }, { tool: 'decrypt_pdf' }, { tool: 'show_javascript' }, { tool: 'sanitize' }] },
    { title: t.g_sign, items: [
      { tool: 'sign_pdf', big: true }, { tool: 'verify_signatures', big: true }, { tool: 'list_signing_certificates' }, { tool: 'timestamp_pdf' }, { tool: 'add_ltv' }, { tool: 'check_quantum_readiness' },
      ...(desktop?.tsaSet ? [{ act: 'tsa', label: t.tsaTitle, icon: 'timestamp_pdf', run: () => tsaDialog() }] : []),
    ] },
  ],
  convert: [
    { title: t.g_recognize, items: [{ tool: 'ocr', big: true }, { tool: 'fix_text_encoding' }] },
    { title: t.export, items: [{ act: 'word', label: t.taskWord, icon: 'export_document', big: true, run: () => exportWord() }, { tool: 'export_document' }, { tool: 'export_images' }, { tool: 'extract_tables' }] },
    { title: t.g_toPdf, items: [{ tool: 'convert_to_pdf', big: true }, { tool: 'images_to_pdf' }, { tool: 'split_scanned_photos' },
      ...(desktop?.scan && /Win/i.test(navigator.platform) ? [{ act: 'scan', label: lang === 'tr' ? 'Tarayıcıdan tara' : 'Scan from a scanner', icon: 'scanner', run: () => { void scanDialog(); }, off: () => false } as Item] : []),
      ...(desktop?.webToPdf ? [{ act: 'web', label: lang === 'tr' ? 'Web sayfasından PDF' : 'Web page to PDF', icon: 'web', run: () => { void webToPdfDialog(); }, off: () => false } as Item] : [])] },
    { title: t.g_improve, items: [{ tool: 'reduce_images', big: true }, { tool: 'optimize' }, { tool: 'compress_as_images' }, { tool: 'repair' }, { tool: 'adjust_colors' }] },
    { title: t.g_standards, items: [{ tool: 'convert_to_pdfa' }, { tool: 'check_pdfa' }, { tool: 'check_accessibility' }, { tool: 'auto_tag' },
      { act: 'tags', label: lang === 'tr' ? 'Etiketler ve okuma sırası' : 'Tags and reading order', icon: 'tags', run: () => { void tagsDialog(); } }] },
  ],
  model3d: [{ title: t.models3d, items: [{ mode: 'model3d', big: true }, { tool: 'list_3d_models' }, { tool: 'extract_3d_model' }] }],
};

const CAT_TITLES: Record<Cat, string> = {
  view: t.r_view, edit: t.r_edit, comment: t.r_comment, pages: t.pages, forms: t.forms, protect: t.r_protect, convert: t.r_convert, model3d: categoryTitles.model3d,
};

/** Short toolbar labels; the dialog title keeps the full tool name. */
const SHORT: Record<string, [string, string]> = {
  fix_text_encoding: ['Metni düzelt', 'Fix text'],
  replace_text: ['Metni değiştir', 'Replace text'], add_watermark: ['Filigran', 'Watermark'], add_header_footer: ['Üst/alt bilgi', 'Header/footer'],
  add_page_numbers: ['Sayfa no', 'Page numbers'], add_qr_code: ['QR kod', 'QR code'], add_attachment: ['Dosya ekle', 'Attach file'], link_toc: ['İçindekileri bağla', 'Link contents'],
  remove_annotations: ['Açıklamaları sil', 'Remove annotations'], flatten: ['Düzleştir', 'Flatten'],
  merge_documents: ['Birleştir', 'Merge'], split_document: ['Böl', 'Split'], crop_pages: ['Kenar boşluğuyla kırp', 'Crop by margins'], resize_pages: ['Sayfa boyutu', 'Page size'],
  reverse_pages: ['Ters çevir', 'Reverse'], n_up: ['N-up', 'N-up'], booklet: ['Kitapçık', 'Booklet'], overlay_pdf: ['Antet / bindir', 'Overlay'],
  remove_blank_pages: ['Boş sayfaları sil', 'Remove blanks'], auto_rotate: ['Otomatik döndür', 'Auto-rotate'], deskew: ['Eğriliği düzelt', 'Straighten'], adjust_colors: ['Renk / gri ton', 'Colours'], repair: ['Onar', 'Repair'], split_scanned_photos: ['Fotoğrafları ayır', 'Split photos'], show_javascript: ['Betikleri göster', 'Show scripts'],
  create_form_field: ['Alan oluştur (koordinatla)', 'Add field (coordinates)'], detect_form_fields: ['Alanları bul', 'Find fields'], list_form_fields: ['Alanları listele', 'List fields'],
  find_sensitive_data: ['Kişisel veri bul', 'Find personal data'], redact: ['Metne göre karart', 'Redact by text'], encrypt_pdf: ['Parola koru', 'Encrypt'],
  decrypt_pdf: ['Parolayı kaldır', 'Decrypt'], sanitize: ['Gizli verileri temizle', 'Sanitize'], sign_pdf: ['Dijital imza', 'Digital signature'],
  verify_signatures: ['İmzaları doğrula', 'Verify signatures'], timestamp_pdf: ['Zaman damgası', 'Timestamp'], add_ltv: ['LTV', 'LTV'], check_quantum_readiness: ['Kuantum hazırlığı', 'Quantum readiness'],
  ocr: ['OCR', 'OCR'], export_document: ['Excel, PowerPoint', 'To Excel, PowerPoint'], convert_to_pdf: ['Dosyadan PDF', 'File to PDF'],
  images_to_pdf: ['Resimlerden PDF', 'Images to PDF'], export_images: ['Resim olarak kaydet', 'Save as images'], extract_tables: ['Tabloları çıkar', 'Extract tables'],
  compress_as_images: ['Sayfaları resme çevirerek sıkıştır', 'Compress as page images'], reduce_images: ['Dosyayı küçült', 'Reduce file size'], optimize: ['Optimize et', 'Optimize'], convert_to_pdfa: ['PDF/A yap', 'Make PDF/A'],
  check_pdfa: ['PDF/A denetle', 'Check PDF/A'], check_accessibility: ['Erişilebilirlik denetimi', 'Accessibility check'], auto_tag: ['Otomatik etiketle', 'Auto-tag'],
  list_3d_models: ['3B modeller', '3D models'], extract_3d_model: ['3B modeli çıkar', 'Extract 3D model'],
};

const COLOR_TOOLS = new Set<ToolName>(['text', 'highlight', 'underline', 'strike', 'note', 'pen', 'rect', 'ellipse', 'arrow', 'line', 'stamp', 'squiggly', 'cloud', 'polygon', 'caret', 'textbox']);
const WIDTH_TOOLS = new Set<ToolName>(['pen', 'rect', 'ellipse', 'arrow', 'line', 'cloud', 'polygon']);
const SIZE_TOOLS = new Set<ToolName>(['text']);

let current: Cat = (localStorage.getItem('ustapdf.ribbon') as Cat) in CATS ? localStorage.getItem('ustapdf.ribbon') as Cat : 'edit';
let collapsed = localStorage.getItem('ustapdf.ribbonCollapsed') === '1';
let catsEl: HTMLElement;
let rowEl: HTMLElement;
let rootEl: HTMLElement;
let onShowTools: () => void = () => {};
let defs: Map<string, ToolDef> | undefined;

const colorInput = h('input', { type: 'color', value: app.color, title: t.color }) as HTMLInputElement;
colorInput.addEventListener('input', () => { app.color = colorInput.value; });
const widthInput = h('input', { type: 'number', min: 0.5, max: 20, step: 0.5, value: app.strokeWidth, title: t.width }) as HTMLInputElement;
widthInput.addEventListener('change', () => { app.strokeWidth = Number(widthInput.value) || 2; });
const sizeInput = h('input', { type: 'number', min: 4, max: 200, value: app.fontSize, title: t.size }) as HTMLInputElement;
sizeInput.addEventListener('change', () => { app.fontSize = Number(sizeInput.value) || 14; });

export function mountRibbon(el: HTMLElement, viewControls: Node[], showTools: () => void) {
  rootEl = el;
  onShowTools = showTools;
  catsEl = h('div', { class: 'rcats' });
  rowEl = h('div', { class: 'rrow' });
  el.replaceChildren(h('div', { class: 'rtop' }, catsEl, h('span', { class: 'spacer' }),
    h('button', { class: 'all-tools-entry', title: t.allToolsTip, onclick: () => { showPanel('tools'); onShowTools(); } }, icon('alltools'), t.allTools),
    h('span', { class: 'phoneonly' }, ...viewControls)), rowEl);
  renderRibbon();
  let width = 0;
  new ResizeObserver(() => { if (rowEl.clientWidth !== width) { width = rowEl.clientWidth; shrink(); } }).observe(rowEl);
  document.addEventListener('pointerdown', (e) => { if (!(e.target as Element).closest?.('.rgroup.open')) closeGroups(); }, true);
}

function setCollapsed(on: boolean) {
  collapsed = on;
  localStorage.setItem('ustapdf.ribbonCollapsed', on ? '1' : '0');
  renderRibbon();
}

export function renderRibbon() {
  rootEl.classList.toggle('collapsed', collapsed);
  catsEl.replaceChildren(...(Object.keys(CATS) as Cat[]).map((c) => h('button', {
    class: `rcat${c === current ? ' active' : ''}`,
    'aria-pressed': c === current ? 'true' : 'false',
    onclick: () => {
      current = c;
      localStorage.setItem('ustapdf.ribbon', c);
      if (collapsed) setCollapsed(false); else renderRibbon();
    },
    ondblclick: () => setCollapsed(!collapsed),
  }, CAT_TITLES[c])), h('button', {
    class: 'rcat collapse', title: `${collapsed ? t.expandRibbon : t.collapseRibbon} (${t.dblClickTip})`,
    onclick: () => setCollapsed(!collapsed),
  }, collapsed ? '▾' : '▴'));

  defs ??= new Map(availableTools({ files: true, engine: true, ocr: true }).map((d) => [d.name, d]));
  shownItems = [];
  // the phone has no room for the button beside the tabs, so its tool row keeps this group
  const groups: HTMLElement[] = [...CATS[current], { title: '', items: [{ act: 'all', label: t.allTools, tip: t.allToolsTip, icon: 'alltools', big: true, run: () => { showPanel('tools'); onShowTools(); } }] } as Group]
    .map((g) => {
      const items = g.items.map(itemButton).filter((x) => !!x);
      const body = h('div', { class: 'rgbody', onclick: (e: Event) => { if ((e.target as Element).closest('button')) closeGroups(); } }, ...items);
      const first = items.find((x) => x.querySelector('svg'))?.querySelector('svg')?.outerHTML ?? '';
      const el: HTMLElement = h('div', { class: g.title ? 'rgroup' : 'rgroup rg-all', role: 'group', 'aria-label': g.title || t.allTools },
        h('button', { class: 'rbtn big rgopen', title: g.title, 'aria-haspopup': 'true', onclick: () => openGroup(el) }, h('span', { html: first }), h('span', {}, `${g.title} ▾`)),
        body, h('div', { class: 'rgtitle' }, g.title));
      return el;
    });

  const opts: Node[] = [];
  if (COLOR_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.color }, colorInput));
  if (WIDTH_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.width }, t.width, widthInput));
  if (SIZE_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.size }, t.size, sizeInput));
  rowEl.replaceChildren(h('div', { class: 'rtools' }, ...groups), opts.length ? h('div', { class: 'ropts' }, ...opts) : '');
  syncRibbon();
  shrink();
}

let shownItems: { el: HTMLButtonElement; it: { on?: () => boolean; off?: () => boolean } }[] = [];

/** Pressed and disabled looks of the buttons, after the view changed. */
export function syncRibbon() {
  for (const { el, it } of shownItems) {
    if (it.on) { const on = it.on(); el.classList.toggle('active', on); el.setAttribute('aria-pressed', String(on)); }
    if (it.off) el.disabled = it.off();
  }
}

function itemButton(it: Item): HTMLElement | undefined {
  if ('node' in it) return h('div', { class: 'rnode' }, it.node());
  const big = it.big ? ' big' : '';
  if ('mode' in it) {
    const label = (t as any)[`t_${it.mode}`] ?? it.mode;
    return h('button', { class: `rbtn${big}${app.tool === it.mode ? ' active' : ''}`, title: label, 'aria-label': label, 'aria-pressed': String(app.tool === it.mode), onclick: () => app.setTool(it.mode) }, icon(it.mode), h('span', {}, label));
  }
  if ('act' in it) {
    const el = h('button', { class: `rbtn${big}`, title: it.tip ? `${it.label}\n${it.tip}` : it.label, 'aria-label': it.label, onclick: () => void it.run() }, it.icon ? icon(it.icon) : null, h('span', {}, it.label));
    if (it.on || it.off) shownItems.push({ el, it });
    return el;
  }
  const def = defs!.get(it.tool);
  if (!def) return undefined;
  const title = toolTitle(def.name, def.title);
  const short = SHORT[def.name]?.[lang === 'tr' ? 0 : 1] ?? title;
  return h('button', { class: `rbtn cmd${big}`, 'aria-label': short, title: `${title}\n${toolHelp(def.name, toolDescription(def.name, def.description), lang)}`, onclick: () => openToolDialog(def) }, icon(cmdIcon(def.name)), h('span', {}, `${short}…`));
}

/* A narrow window: groups give up space one step at a time, from the right: big buttons become small, labels go,
 * and at last the group is one button that opens it. */
function shrink() {
  const tools = rowEl.querySelector<HTMLElement>('.rtools');
  if (!tools) return;
  const groups = [...tools.querySelectorAll<HTMLElement>('.rgroup')];
  groups.forEach((g) => g.classList.remove('s1', 's2', 's3', 'open'));
  if (matchMedia('(max-width: 760px)').matches || !tools.clientWidth) return;
  const fits = () => tools.scrollWidth <= tools.clientWidth;
  for (const step of ['s1', 's2', 's3']) {
    for (const g of [...groups].reverse()) {
      if (fits()) return;
      if (step !== 's3' || g.querySelectorAll('.rgbody > *').length > 1) g.classList.add(step);
    }
  }
}

const closeGroups = () => rowEl.querySelectorAll('.rgroup.open').forEach((g) => g.classList.remove('open'));

function openGroup(g: HTMLElement) {
  const was = g.classList.contains('open');
  closeGroups();
  if (was) return;
  g.classList.add('open');
  const b = g.getBoundingClientRect(), body = g.querySelector<HTMLElement>('.rgbody')!;
  body.style.top = `${b.bottom + 2}px`;
  body.style.left = `${Math.max(4, Math.min(b.left, innerWidth - body.offsetWidth - 8))}px`;
}

/** Icon of a toolbar command: its tool name, except where a drawing tool already uses that name. */
function cmdIcon(name: string) {
  const key = name === 'redact' ? 'redact_text' : name;
  if (!(key in ICONS)) console.warn(`UstaPDF: no toolbar icon for ${name}`);
  return key;
}

function openToolDialog(def: ToolDef) {
  const title = toolTitle(def.name, def.title);
  const form = buildForm(def, {
    // the document changed: close the dialog and say so (results of read-only tools stay in the dialog)
    onChanged: (r) => {
      (document.querySelector('.modal-bg') as HTMLElement | null)?.dispatchEvent(new MouseEvent('click'));
      if (def.name === 'add_attachment') {
        if (matchMedia('(max-width: 760px)').matches) { showPanel('doc'); onShowTools(); } else showLeft('attachments');
        toast(t.attachedHint, false, 6000);
        // the panel re-renders after the change: bring the attachment list into view, briefly marked
        let tries = 0;
        const reveal = () => {
          const sec = document.getElementById('doc-attachments');
          if (!sec && tries++ < 20) { setTimeout(reveal, 150); return; }
          sec?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          sec?.classList.add('flash');
          setTimeout(() => sec?.classList.remove('flash'), 1800);
        };
        setTimeout(reveal, 300);
      }
      else { const s = sayDone(def.name, r, lang === 'tr'); toast(s ?? `${title}: ${t.doneSaveHint}`, false, s && s.length > 70 ? 9000 : 5000); }
    },
  });
  form.classList.add('dialog');
  void modal(title, form, [{ label: t.close }]);
}

/** The user's own time-stamp server and login (desktop; the password stays in the main process). */
async function tsaDialog() {
  const cur = await desktop!.tsaGet!();
  const url = h('input', { value: cur?.url ?? '', placeholder: 'https://…', style: { width: '100%' } }) as HTMLInputElement;
  const user = h('input', { value: cur?.username ?? '', autocomplete: 'off', style: { width: '100%' } }) as HTMLInputElement;
  const pw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: cur?.hasPassword ? t.tsaKeep : '', style: { width: '100%' } }) as HTMLInputElement;
  const field = (label: string, el: HTMLElement) => h('label', { style: { display: 'block', marginTop: '8px' } }, label, el);
  const body = h('div', { style: { width: '440px' } }, h('p', { class: 'muted', style: { marginTop: '0' } }, t.tsaHint), field(t.tsaUrl, url), field(t.tsaUser, user), field(t.tsaPassword, pw));
  await modal(t.tsaTitle, body, [
    { label: t.close },
    {
      label: t.save, primary: true, onClick: async () => {
        try {
          const r = await desktop!.tsaSet!(url.value.trim() ? { url: url.value.trim(), username: user.value.trim() || undefined, password: pw.value || undefined } : null);
          ctx.tsa = r ? { url: r.url } : undefined;
          toast(r ? t.tsaSaved : t.tsaCleared);
        } catch (e: any) { toast(e?.message ?? String(e), true); return false; }
      },
    },
  ]);
}
