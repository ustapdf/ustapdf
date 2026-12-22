/* Top toolbar: category tabs, then that category's drawing tools and commands. */
import { availableTools, ToolDef } from '@ustapdf/core';
import { app, desktop, ToolName } from './app';
import { ctx } from './host';
import { files } from './host';
import { categoryTitles, lang, t, toolDescription, toolTitle } from './i18n';
import { buildForm, showPanel } from './panels';
import { deleteSelected, pagesArg } from './thumbs';
import { fileBytes, h, icon, ICONS, modal, pickFiles, run, toast } from './ui';

type Cat = 'edit' | 'comment' | 'pages' | 'forms' | 'protect' | 'convert' | 'model3d';
type Item =
  | { mode: ToolName }
  | { act: string; label: string; icon?: string; run: () => unknown }
  | { tool: string };

const sel = () => pagesArg();

const CATS: Record<Cat, Item[]> = {
  edit: [
    { mode: 'select' }, { mode: 'hand' }, { mode: 'text' }, { mode: 'edittext' }, { mode: 'image' }, { mode: 'signature' }, { mode: 'link' }, { tool: 'link_toc' }, { mode: 'whiteout' },
    { tool: 'replace_text' }, { tool: 'add_watermark' }, { tool: 'add_header_footer' }, { tool: 'add_page_numbers' }, { tool: 'add_qr_code' }, { tool: 'add_attachment' },
  ],
  comment: [
    { mode: 'highlight' }, { mode: 'underline' }, { mode: 'strike' }, { mode: 'note' }, { mode: 'pen' },
    { mode: 'rect' }, { mode: 'ellipse' }, { mode: 'arrow' }, { mode: 'line' }, { mode: 'stamp' }, { mode: 'eraser' },
    { tool: 'remove_annotations' }, { tool: 'flatten' },
  ],
  pages: [
    { act: 'rotl', label: t.rotateL, icon: 'rotl', run: () => run('rotate_pages', { pages: sel(), angle: -90 }, { quiet: true }) },
    { act: 'rotr', label: t.rotateR, icon: 'rotr', run: () => run('rotate_pages', { pages: sel(), angle: 90 }, { quiet: true }) },
    { act: 'del', label: t.del, icon: 'trash', run: () => deleteSelected() },
    { act: 'dup', label: t.duplicate, icon: 'copy', run: () => run('duplicate_pages', { pages: sel() }, { quiet: true }) },
    { act: 'blank', label: t.insertBlank, icon: 'plus', run: () => run('insert_blank_pages', { after: app.page }, { quiet: true }) },
    {
      act: 'ins', label: t.insertPdf, icon: 'insert', run: async () => {
        const [f] = await pickFiles('application/pdf,.pdf');
        if (!f) return;
        files.add(f.name, await fileBytes(f));
        await run('insert_pdf', { source: f.name, after: app.page });
      },
    },
    { act: 'ext', label: t.extract, icon: 'extract', run: () => run('extract_pages', { pages: sel() }) },
    { tool: 'merge_documents' }, { tool: 'split_document' }, { tool: 'crop_pages' }, { tool: 'resize_pages' }, { tool: 'reverse_pages' }, { tool: 'n_up' }, { tool: 'booklet' }, { tool: 'overlay_pdf' }, { tool: 'remove_blank_pages' }, { tool: 'auto_rotate' },
  ],
  forms: [
    { mode: 'field' }, { act: 'fill', label: t.fillForm, icon: 'form', run: () => showPanel('form') },
    { tool: 'detect_form_fields' }, { tool: 'create_form_field' }, { tool: 'list_form_fields' }, { tool: 'flatten' },
  ],
  protect: [
    { mode: 'redact' },
    { tool: 'find_sensitive_data' }, { tool: 'redact' }, { tool: 'encrypt_pdf' }, { tool: 'decrypt_pdf' }, { tool: 'show_javascript' }, { tool: 'sanitize' },
    { tool: 'sign_pdf' }, { tool: 'list_signing_certificates' }, { tool: 'verify_signatures' }, { tool: 'timestamp_pdf' }, { tool: 'add_ltv' },
    ...(desktop?.tsaSet ? [{ act: 'tsa', label: t.tsaTitle, icon: 'timestamp_pdf', run: () => tsaDialog() }] : []),
  ],
  convert: [
    { tool: 'ocr' }, { tool: 'fix_text_encoding' }, { tool: 'export_document' }, { tool: 'convert_to_pdf' }, { tool: 'images_to_pdf' }, { tool: 'export_images' },
    { tool: 'extract_tables' }, { tool: 'compress_as_images' }, { tool: 'adjust_colors' }, { tool: 'optimize' }, { tool: 'repair' }, { tool: 'split_scanned_photos' }, { tool: 'convert_to_pdfa' }, { tool: 'check_pdfa' },
    { tool: 'check_accessibility' }, { tool: 'auto_tag' },
  ],
  model3d: [{ mode: 'model3d' }, { tool: 'list_3d_models' }, { tool: 'extract_3d_model' }],
};

const CAT_TITLES: Record<Cat, string> = {
  edit: t.r_edit, comment: t.r_comment, pages: t.pages, forms: t.forms, protect: t.r_protect, convert: t.r_convert, model3d: categoryTitles.model3d,
};

/** Short toolbar labels; the dialog title keeps the full tool name. */
const SHORT: Record<string, [string, string]> = {
  fix_text_encoding: ['Metni düzelt', 'Fix text'],
  replace_text: ['Metni değiştir', 'Replace text'], add_watermark: ['Filigran', 'Watermark'], add_header_footer: ['Üst/alt bilgi', 'Header/footer'],
  add_page_numbers: ['Sayfa no', 'Page numbers'], add_qr_code: ['QR kod', 'QR code'], add_attachment: ['Dosya ekle', 'Attach file'], link_toc: ['İçindekileri bağla', 'Link contents'],
  remove_annotations: ['Açıklamaları sil', 'Remove annotations'], flatten: ['Düzleştir', 'Flatten'],
  merge_documents: ['Birleştir', 'Merge'], split_document: ['Böl', 'Split'], crop_pages: ['Kırp', 'Crop'], resize_pages: ['Sayfa boyutu', 'Page size'],
  reverse_pages: ['Ters çevir', 'Reverse'], n_up: ['N-up', 'N-up'], booklet: ['Kitapçık', 'Booklet'], overlay_pdf: ['Antet / bindir', 'Overlay'],
  remove_blank_pages: ['Boş sayfaları sil', 'Remove blanks'], auto_rotate: ['Otomatik döndür', 'Auto-rotate'], adjust_colors: ['Renk / gri ton', 'Colours'], repair: ['Onar', 'Repair'], split_scanned_photos: ['Fotoğrafları ayır', 'Split photos'], show_javascript: ['Betikleri göster', 'Show scripts'],
  create_form_field: ['Alan oluştur (koordinatla)', 'Add field (coordinates)'], detect_form_fields: ['Alanları bul', 'Find fields'], list_form_fields: ['Alanları listele', 'List fields'],
  find_sensitive_data: ['Kişisel veri bul', 'Find personal data'], redact: ['Metne göre karart', 'Redact by text'], encrypt_pdf: ['Parola koru', 'Encrypt'],
  decrypt_pdf: ['Parolayı kaldır', 'Decrypt'], sanitize: ['Gizli verileri temizle', 'Sanitize'], sign_pdf: ['Dijital imza', 'Digital signature'],
  verify_signatures: ['İmzaları doğrula', 'Verify signatures'], timestamp_pdf: ['Zaman damgası', 'Timestamp'], add_ltv: ['LTV', 'LTV'],
  ocr: ['OCR', 'OCR'], export_document: ["Word / Excel'e aktar", 'To Word / Excel'], convert_to_pdf: ['Dosyadan PDF', 'File to PDF'],
  images_to_pdf: ['Resimlerden PDF', 'Images to PDF'], export_images: ['Resim olarak kaydet', 'Save as images'], extract_tables: ['Tabloları çıkar', 'Extract tables'],
  compress_as_images: ['Sıkıştır', 'Compress'], optimize: ['Optimize et', 'Optimize'], convert_to_pdfa: ['PDF/A yap', 'Make PDF/A'],
  check_pdfa: ['PDF/A denetle', 'Check PDF/A'], check_accessibility: ['Erişilebilirlik denetimi', 'Accessibility check'], auto_tag: ['Otomatik etiketle', 'Auto-tag'],
  list_3d_models: ['3B modeller', '3D models'], extract_3d_model: ['3B modeli çıkar', 'Extract 3D model'],
};

const COLOR_TOOLS = new Set<ToolName>(['text', 'highlight', 'underline', 'strike', 'note', 'pen', 'rect', 'ellipse', 'arrow', 'line', 'stamp']);
const WIDTH_TOOLS = new Set<ToolName>(['pen', 'rect', 'ellipse', 'arrow', 'line']);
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
  el.replaceChildren(h('div', { class: 'rtop' }, catsEl, h('span', { class: 'spacer' }), ...viewControls), rowEl);
  renderRibbon();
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
  const buttons: Node[] = [];
  let lastKind = '';
  for (const it of CATS[current]) {
    const kind = 'mode' in it ? 'mode' : 'act' in it ? 'act' : 'tool';
    if (lastKind && kind !== lastKind && !(lastKind === 'mode' && kind === 'act')) buttons.push(h('span', { class: 'sep' }));
    lastKind = kind;
    if ('mode' in it) {
      const label = (t as any)[`t_${it.mode}`] ?? it.mode;
      buttons.push(h('button', { class: `rbtn${app.tool === it.mode ? ' active' : ''}`, title: label, onclick: () => app.setTool(it.mode) }, icon(it.mode), h('span', {}, label)));
    } else if ('act' in it) {
      buttons.push(h('button', { class: 'rbtn', title: it.label, onclick: () => void it.run() }, it.icon ? icon(it.icon) : null, h('span', {}, it.label)));
    } else {
      const def = defs.get(it.tool);
      if (!def) continue;
      const title = toolTitle(def.name, def.title);
      const short = SHORT[def.name]?.[lang === 'tr' ? 0 : 1] ?? title;
      buttons.push(h('button', { class: 'rbtn cmd', 'aria-label': short, title: `${title}\n${toolDescription(def.name, def.description)}`, onclick: () => openToolDialog(def) }, icon(cmdIcon(def.name)), h('span', {}, `${short}…`)));
    }
  }
  buttons.push(h('span', { class: 'sep' }), h('button', { class: 'rbtn cmd', title: t.allToolsTip, onclick: () => { showPanel('tools'); onShowTools(); } }, icon('alltools'), h('span', {}, t.allTools)));

  const opts: Node[] = [];
  if (COLOR_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.color }, colorInput));
  if (WIDTH_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.width }, t.width, widthInput));
  if (SIZE_TOOLS.has(app.tool)) opts.push(h('label', { class: 'ropt', title: t.size }, t.size, sizeInput));
  rowEl.replaceChildren(h('div', { class: 'rtools' }, ...buttons), opts.length ? h('div', { class: 'ropts' }, ...opts) : '');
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
    onChanged: () => {
      (document.querySelector('.modal-bg') as HTMLElement | null)?.dispatchEvent(new MouseEvent('click'));
      if (def.name === 'add_attachment') {
        showPanel('doc'); onShowTools(); toast(t.attachedHint, false, 6000);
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
      else toast(`${title}: ${t.doneSaveHint}`, false, 5000);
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
