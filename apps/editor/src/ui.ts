import { callTool, restrictionsOf, ToolResult, toolMap } from '@ustapdf/core';
import { activeDoc } from './app';
import { logged } from './activity';
import { recorded } from './recorder';
import { ctx } from './host';
import { lang, t, toolTitle } from './i18n';
import { gaveUp, sayDone, sayError } from './say';

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') (el as any)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

let toastTimer: any;
export function toast(msg: string, err = false, ms = 3200, action?: { label: string; run: () => void }) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: `toast${err ? ' err' : ''}` }, msg, action ? h('button', { type: 'button', class: 'toastbtn', onclick: () => { el.remove(); action.run(); } }, action.label) : '');
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), err ? ms * 1.8 : ms);
}

let busyCount = 0;
export function busy(on: boolean) {
  busyCount += on ? 1 : -1;
  let el = document.querySelector('.busy');
  if (busyCount > 0 && !el) document.body.append(h('div', { class: 'busy' }));
  else if (busyCount <= 0) { busyCount = 0; el?.remove(); }
}

/** Run a shared tool from the UI: same code path the AI and MCP clients use. */
/** What an error message offers besides its words (set by the program: report the problem). */
let action: ((tool: string, message: string) => { label: string; run: () => void }) | undefined;
export const onErrorOffer = (f: typeof action) => { action = f; };

/** What a tool's answer means to the person at the screen: one plain sentence in their language. */
export function said(name: string, r: ToolResult): string {
  const title = toolTitle(name, toolMap.get(name)?.title ?? name);
  return r.isError ? sayError(title, r, lang === 'tr') : sayDone(name, r, lang === 'tr') ?? `${title}: ${t.toolDone}`;
}
/** The same for an error that came from elsewhere (the desktop shell, a script). */
export const saidError = (what: string, e: unknown): string => sayError(what, { text: String((e as Error)?.message ?? e) }, lang === 'tr', false);

export async function run(name: string, args: Record<string, unknown>, o: { quiet?: boolean } = {}): Promise<ToolResult> {
  busy(true);
  try {
    const call = () => recorded(name, args, () => logged('user', name, args, () => callTool(name, args, ctx)));
    let r = await call();
    // a restricted document: ask for the owner password, then do what was asked
    if (r.isError && (r.data as any)?.error?.code === 'restricted' && await unlock()) r = await call();
    if (r.isError && gaveUp(r)) toast(said(name, r));
    else if (r.isError) toast(said(name, r), true, action ? 6000 : undefined, action?.(name, r.text));
    else if (!o.quiet) { const s = said(name, r); toast(s, false, s.length > 70 ? 8000 : undefined); }
    if (r.signaturesInvalidated) await signatureBroken();
    return r;
  } finally {
    busy(false);
  }
}

/** Ask for the owner password of the active restricted document until it opens or the user gives up. */
export async function unlock(): Promise<boolean> {
  const d = activeDoc();
  if (!d || !restrictionsOf(d.bytes)) return false;
  for (let title = t.ownerPassword; ;) {
    const password = await ask(`🔒 ${d.name}: ${title}`, '', '', false, true);
    if (password === null) return false;
    if (password && !(await callTool('decrypt_pdf', { doc: d.id, password }, ctx)).isError) return true;
    title = t.wrongPassword;
  }
}

/** An edit rewrote a signed document: offer to undo it (#2). */
export async function signatureBroken() {
  let undo = false;
  await modal(t.signedBroke, h('p', { style: { maxWidth: '420px' } }, t.signedBrokeQ), [
    { label: t.keepChange },
    { label: t.undo, primary: true, onClick: () => { undo = true; } },
  ]);
  if (undo) await callTool('undo', {}, ctx);
}

export function modal(title: string, body: HTMLElement, actions: { label: string; primary?: boolean; onClick?: () => boolean | void | Promise<boolean | void> }[]): Promise<void> {
  return new Promise((resolve) => {
    const close = () => { bg.remove(); resolve(); };
    const bg = h('div', { class: 'modal-bg', onclick: (e: MouseEvent) => { if (e.target === bg) close(); } },
      h('div', { class: 'modal' }, h('strong', {}, title), body,
        h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, ...actions.map((a) => h('button', {
          class: a.primary ? 'primary' : '',
          onclick: async () => { if ((await a.onClick?.()) !== false) close(); },
        }, a.label)))));
    document.body.append(bg);
    (body.querySelector('input,textarea') as HTMLElement | null)?.focus();
  });
}

export async function ask(title: string, placeholder = '', initial = '', multiline = false, secret = false): Promise<string | null> {
  const input = multiline
    ? h('textarea', { placeholder, rows: 4, style: { width: '420px' } }, initial) as HTMLTextAreaElement
    : h('input', { type: secret ? 'password' : 'text', placeholder, value: initial, style: { width: '420px' } }) as HTMLInputElement;
  let value: string | null = null;
  if (!multiline) input.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') { value = input.value; (document.querySelector('.modal-bg') as HTMLElement)?.click(); } });
  await modal(title, input, [{ label: t.close }, { label: t.done, primary: true, onClick: () => { value = input.value; } }]);
  return value;
}

/** A picture made by a tool. Its bytes are let go of once it is shown. */
export function picture(img: { data: Uint8Array; mimeType: string }, attrs: Record<string, any> = {}): HTMLImageElement {
  const url = URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mimeType }));
  const el = h('img', { ...attrs, src: url }) as HTMLImageElement;
  el.onload = el.onerror = () => URL.revokeObjectURL(url);
  return el;
}

export function pickFiles(accept: string, multiple = false): Promise<File[]> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } }) as HTMLInputElement;
    input.onchange = () => { resolve([...(input.files ?? [])]); input.remove(); };
    document.body.append(input);
    input.click();
  });
}

export async function fileBytes(f: File): Promise<Uint8Array> {
  return new Uint8Array(await f.arrayBuffer());
}

export const ICONS: Record<string, string> = {
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  save: '<path d="M5 3h12l4 4v14H3V3z"/><path d="M7 3v6h10V3M7 21v-8h10v8"/>',
  select: '<path d="M5 3l14 8-6 2-3 6z"/>',
  print: '<path d="M7 9V3h10v6"/><path d="M7 17H4V9h16v8h-3"/><path d="M7 14h10v7H7z"/>',
  saveAs: '<path d="M12 21H5V3h11l4 4v5"/><path d="M8 3v5h7V3"/><path d="M14 21l.7-2.8 5.6-5.6 2.1 2.1-5.6 5.6z"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12"/><path d="M11 11V4a1.5 1.5 0 0 1 3 0v7"/><path d="M14 11V5.5a1.5 1.5 0 0 1 3 0V12"/><path d="M17 9.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.6-2.2L4.6 15.6a1.6 1.6 0 0 1 2.4-2.1L8 14.5"/>',
  first: '<path d="M18 5l-8 7 8 7M6 5v14"/>',
  prev: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  last: '<path d="M6 5l8 7-8 7M18 5v14"/>',
  back: '<circle cx="12" cy="12" r="9"/><path d="M16.5 12h-9M11 8.5L7.5 12l3.5 3.5"/>',
  fwd: '<circle cx="12" cy="12" r="9"/><path d="M7.5 12h9M13 8.5l3.5 3.5-3.5 3.5"/>',
  actual: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 11.5l1.5-1v6M14 11.5l1.5-1v6"/><path d="M12.5 12.5v.1M12.5 15.5v.1"/>',
  fitWidth: '<path d="M7 3h10v18H7z"/><path d="M1.5 12H5M3.5 10L1.5 12l2 2M22.5 12H19M20.5 10l2 2-2 2"/>',
  fitPage: '<rect x="7.5" y="6.5" width="9" height="11"/><path d="M3 7V3h4M17 3h4v4M21 17v4h-4M7 21H3v-4"/>',
  zoomIn: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21M10.5 7.5v6M7.5 10.5h6"/>',
  zoomOut: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21M7.5 10.5h6"/>',
  lSingle: '<rect x="6" y="3.5" width="12" height="17" rx="1"/>',
  lCont: '<path d="M6 2v6h12V2M6 22v-9.5h12V22"/>',
  lTwo: '<rect x="2.5" y="5" width="8.5" height="14" rx="1"/><rect x="13" y="5" width="8.5" height="14" rx="1"/>',
  lTwoCont: '<path d="M2.5 2v7H11V2M13 2v7h8.5V2M2.5 22v-9H11v9M13 22v-9h8.5v9"/>',
  ruler: '<rect x="2" y="8" width="20" height="8" rx="1"/><path d="M6 8v3M10 8v4M14 8v3M18 8v4"/>',
  speak: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  grid: '<path d="M3 3h18v18H3zM9 3v18M15 3v18M3 9h18M3 15h18"/>',
  guides: '<path d="M8 2v20M2 8h20" stroke-dasharray="3 2"/><rect x="11.5" y="11.5" width="8" height="8"/>',
  snap: '<path d="M6 4v8a6 6 0 0012 0V4h-4v8a2 2 0 01-4 0V4zM6 8h4M14 8h4"/>',
  full: '<path d="M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6"/>',
  pages: '<rect x="8" y="7" width="12" height="14" rx="1"/><path d="M5 17V4a1 1 0 011-1h10"/>',
  outline: '<path d="M6 3h12v18l-6-4.5L6 21z"/>',
  panelLeft: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  edittext: '<path d="M4 5h13M4 9h9M4 13h5"/><path d="M11 20l.8-3.2 6.4-6.4 2.4 2.4-6.4 6.4z"/>',
  highlight: '<path d="M4 20h16"/><path d="M7 16l9-9 3 3-9 9H7z"/>',
  underline: '<path d="M7 4v7a5 5 0 0010 0V4M5 20h14"/>',
  strike: '<path d="M4 12h16M16 6a4 3 0 00-8 0c0 4 8 2 8 6a4 3 0 01-8 0"/>',
  note: '<path d="M5 4h14v12l-4 4H5z"/><path d="M15 20v-4h4"/>',
  pen: '<path d="M4 20c4-1 5-6 9-9l4-4 3 3-4 4c-3 4-8 5-9 9"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
  arrow: '<path d="M5 19L19 5M10 5h9v9"/>',
  line: '<path d="M5 19L19 5"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 8"/>',
  signature: '<path d="M3 17c3-6 5-9 6-6s-2 7 1 6 3-5 5-3 2 3 6 1"/><path d="M3 21h18"/>',
  initials: '<path d="M5 17c2-5 4-8 5-5s-1 5 2 4 3-4 6-2"/><path d="M7 21h10"/>',
  check: '<path d="M4 12.5l5 5L20 6"/>',
  squiggly: '<path d="M7 4l5 11 5-11"/><path d="M3 20c1.5-2 3-2 4.5 0s3 2 4.5 0 3-2 4.5 0 3 2 4.5 0"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.7-7.9 5.5 5.5 0 0 1 10.6-1.3A4.6 4.6 0 0 1 17.5 18z"/>',
  polygon: '<path d="M12 3l8.5 6.2-3.2 10H6.7l-3.2-10z"/>',
  caret: '<path d="M5 19l7-12 7 12"/><path d="M12 3v2"/>',
  textbox: '<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M8 10h8M12 10v6"/>',
  cross: '<path d="M6 6l12 12M18 6L6 18"/>',
  dot: '<circle cx="12" cy="12" r="4" fill="currentColor"/>',
  whiteout: '<rect x="4" y="7" width="16" height="10" rx="1" fill="currentColor" fill-opacity=".15"/><path d="M8 12h8"/>',
  redact: '<rect x="4" y="8" width="16" height="8" fill="currentColor"/>',
  link: '<path d="M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1"/>',
  stamp: '<path d="M9 4h6l-1 7h4v4H6v-4h4zM5 20h14"/>',
  model3d: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  eraser: '<path d="M16 3l5 5-11 11H5l-2-2z"/><path d="M9 8l7 7"/>',
  rotl: '<path d="M4 4v5h5"/><path d="M4.5 9A8 8 0 1112 20"/>',
  callout: '<rect x="8" y="3" width="13" height="9" rx="1.5"/><path d="M10 12l-6 8M4 20l1-4M4 20l4-1"/>',
  tags: '<path d="M4 5h9M4 10h7M8 15h9M8 20h6"/><path d="M19 4v6M17 8l2 2 2-2"/>',
  scanner: '<path d="M4 13h16v6H4z"/><path d="M5 13l13-6M8 16h2"/>',
  split: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
  measure: '<path d="M3 17L17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/>',
  area: '<path d="M4 5h11l5 7-4 8H6z"/><path d="M9 12h6"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>',
  deskew: '<path d="M5 6l13-2 1 14-13 2z"/><path d="M8 10l8-1M8.5 14l8-1"/>',
  rotr: '<path d="M20 4v5h-5"/><path d="M19.5 9A8 8 0 1012 20"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="1"/><path d="M16 8V4H4v12h4"/>',
  plus: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 10v7M9 13.5h7"/>',
  insert: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 9v8M9.5 14l3 3 3-3"/>',
  extract: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 17V9M9.5 12l3-3 3 3"/>',
  form: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h8M8 17h4"/>',
  /* toolbar commands, keyed by tool name */
  replace_text: '<path d="M3 17l3.5-9 3.5 9M4.4 14h4.2"/><path d="M13 12h7M17.5 9.5L20 12l-2.5 2.5"/>',
  add_watermark: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 17l7-7" stroke-dasharray="2 2"/>',
  add_header_footer: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M8 6.5h8M8 17.5h8"/>',
  add_page_numbers: '<path d="M6 3h9l4 4v14H6z"/><path d="M10.5 10.5l-1 7M14 10.5l-1 7M8.5 12.5h6.5M8 15.5h6.5"/>',
  link_toc: '<path d="M4 6h9M4 11h6M4 16h8"/><path d="M15.5 13.5l2-2a2.1 2.1 0 013 3l-2 2a2.1 2.1 0 01-3 0M18.5 18.5l-2 2a2.1 2.1 0 01-3-3l2-2a2.1 2.1 0 013 0"/>',
  add_qr_code: '<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 20h2M18 14h2"/>',
  add_attachment: '<path d="M20 11l-8 8a5 5 0 01-7-7l8-8a3.5 3.5 0 015 5l-8 8a2 2 0 01-3-3l7-7"/>',
  remove_annotations: '<path d="M5 4h14v12l-4 4H5z"/><path d="M9.5 8.5l5 5M14.5 8.5l-5 5"/>',
  flatten: '<path d="M12 3l8 4-8 4-8-4z"/><path d="M12 13v5M9.5 15.5L12 18l2.5-2.5M4 21h16"/>',
  merge_documents: '<path d="M4 3h6v7H4zM14 3h6v7h-6z"/><path d="M7 10v2.5l5 3 5-3V10M12 15.5V21"/>',
  split_document: '<path d="M6 10V3h12v7M6 14v7h12v-7"/><path d="M3 12h18" stroke-dasharray="2 2"/>',
  crop_pages: '<path d="M6 2v16h16"/><path d="M2 6h16v16"/>',
  crop: '<path d="M6 2v16h16"/><path d="M2 6h16v16"/>',
  reduce_images: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M14 10l-4 4M10 10v4h4"/>',
  resize_pages: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M9 15l6-6M11 9h4v4M9 11v4h4"/>',
  reverse_pages: '<path d="M8 4v16M4.5 7.5L8 4l3.5 3.5M16 20V4M12.5 16.5L16 20l3.5-3.5"/>',
  booklet: '<path d="M12 5v15"/><path d="M12 5C9 3.5 6 3.5 3 4.5v14c3-1 6-1 9 .5 3-1.5 6-1.5 9-.5v-14c-3-1-6-1-9 .5z"/>',
  overlay_pdf: '<rect x="3" y="7" width="12" height="14" rx="1"/><path d="M9 7V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-5"/>',
  remove_blank_pages: '<path d="M6 3h8l4 4v14H6z"/><path d="M9 13l6 6M15 13l-6 6"/>',
  show_javascript: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
  auto_rotate: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/><path d="M9 9h6M9 13h4"/>',
  adjust_colors: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18" /><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>',
  repair: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  split_scanned_photos: '<rect x="3" y="4" width="8" height="7" rx="1"/><rect x="13" y="12" width="8" height="7" rx="1" transform="rotate(-8 17 15.5)"/><path d="M3 20h6M15 4h6"/>',
  n_up: '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/>',
  field: '<rect x="3" y="8" width="13" height="8" rx="1" stroke-dasharray="2.5 2"/><path d="M6 12h4M19 5v6M16 8h6"/>',
  detect_form_fields: '<rect x="2" y="5" width="10" height="5" rx="1"/><rect x="2" y="13" width="10" height="5" rx="1"/><circle cx="17.5" cy="14.5" r="3"/><path d="M19.7 16.7L22 19"/>',
  create_form_field: '<rect x="2" y="7" width="12" height="10" rx="1"/><path d="M5 12h5M19 9v6M16 12h6"/>',
  list_form_fields: '<path d="M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17M11 6h9M11 12h9M11 18h9"/>',
  find_sensitive_data: '<circle cx="10" cy="10" r="6.5"/><path d="M15 15l5.5 5.5"/><circle cx="10" cy="8.3" r="1.7"/><path d="M7.2 13.2a2.8 2.8 0 015.6 0"/>',
  redact_text: '<path d="M4 6h16M4 18h12"/><rect x="4" y="10" width="12" height="4" fill="currentColor"/>',
  encrypt_pdf: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>',
  decrypt_pdf: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 017.6-1.8"/>',
  sanitize: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18"/>',
  sign_pdf: '<circle cx="12" cy="9" r="5"/><path d="M9.2 13.2L7.5 21l4.5-2.5 4.5 2.5-1.7-7.8"/>',
  verify_signatures: '<path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
  timestamp_pdf: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  add_ltv: '<path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6z"/><path d="M12 8v4l2.5 1.5"/>',
  fix_text_encoding: '<path d="M4 7V5h10v2M9 5v12M7 17h4"/><path d="M14 14l2 2 4-5"/>',
  ocr: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><path d="M8 10h8M8 14h6"/>',
  export_document: '<path d="M14 3H6v18h12v-5M14 3l4 4v2"/><path d="M11 12.5h10M18 9.5l3 3-3 3"/>',
  convert_to_pdf: '<path d="M10 3h5l4 4v14H6v-5M6 9V3h4"/><path d="M2 12.5h10M9 9.5l3 3-3 3"/>',
  images_to_pdf: '<rect x="3" y="7" width="13" height="12" rx="1"/><path d="M7 4h13v12"/><path d="M16 16l-4-4-7 7"/><circle cx="7.5" cy="11" r="1.3"/>',
  export_images: '<rect x="3" y="4" width="14" height="12" rx="1"/><circle cx="8" cy="8.5" r="1.4"/><path d="M17 13l-4-3.5-8 6.5M20 14v7M17 18l3 3 3-3"/>',
  extract_tables: '<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M3 10h18M3 14.5h18M9 5v14M15 5v14"/>',
  compress_as_images: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  optimize: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  convert_to_pdfa: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v11h14V9M10 13h4"/>',
  check_quantum_readiness: '<circle cx="12" cy="12" r="1.6"/><ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(30 12 12)"/><ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(150 12 12)"/>',
  check_pdfa: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v11h14V9M9 14l2 2 4-4"/>',
  check_accessibility: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="7.3" r="1.3"/><path d="M7.5 10l4.5 1 4.5-1M12 11v3.2l-2.5 3.8M12 14.2l2.5 3.8"/>',
  auto_tag: '<path d="M3 12V4h8l9 9-8 8z"/><circle cx="7.5" cy="8.5" r="1.5"/>',
  list_3d_models: '<path d="M9 3l6 3.5v7L9 17l-6-3.5v-7z"/><path d="M9 10l6-3.5M9 10v7M9 10L3 6.5M18 16h4M18 20h4"/>',
  extract_3d_model: '<path d="M10 3l6 3.5v7L10 17l-6-3.5v-7z"/><path d="M10 10l6-3.5M10 10v7M10 10L4 6.5M16 20h6M19.5 17.5L22 20l-2.5 2.5"/>',
  alltools: '<circle cx="6" cy="6" r="1.6"/><circle cx="12" cy="6" r="1.6"/><circle cx="18" cy="6" r="1.6"/><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/><circle cx="6" cy="18" r="1.6"/><circle cx="12" cy="18" r="1.6"/><circle cx="18" cy="18" r="1.6"/>',
};

export function icon(name: string) {
  return h('span', { html: `<svg viewBox="0 0 24 24">${ICONS[name] ?? ''}</svg>` });
}

/** The UstaPDF logo (the same drawing as the program icon, build/icon.svg). */
export const logoSvg = (size?: number) => `<svg viewBox="0 0 512 512"${size ? ` width="${size}" height="${size}"` : ''}><defs><linearGradient id="ulg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#E53935"/><stop offset="1" stop-color="#B71C1C"/></linearGradient></defs><rect x="16" y="16" width="480" height="480" rx="104" fill="url(#ulg)"/><path d="M146 92H300L370 162V408Q370 420 358 420H146Q134 420 134 408V104Q134 92 146 92Z" fill="#fff"/><path d="M300 92V150Q300 162 312 162H370Z" fill="#FFCDD2"/><path d="M190 200V300Q190 362 252 362Q314 362 314 300V200" fill="none" stroke="#C62828" stroke-width="40" stroke-linecap="round"/></svg>`;

export interface MenuItem { label?: string; onClick?: () => unknown; disabled?: boolean; /** a dividing line instead of an entry */ sep?: boolean; /** small grey text after the label (a shortcut, a folder) */ hint?: string }
/** A pop-up menu at a point of the window (right-click menus, the recent files list). One at a time. */
export function menu(x: number, y: number, items: MenuItem[]) {
  document.querySelector('.popmenu')?.remove();
  const shown = items.filter((i, n, all) => !i.sep || (n > 0 && n < all.length - 1 && !all[n - 1].sep));
  if (!shown.some((i) => !i.sep)) return;
  const close = () => { el.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', keys, true); window.removeEventListener('blur', close); };
  const away = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
  const keys = (e: KeyboardEvent) => {
    const all = [...el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')], at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus(); }
  };
  const el = h('div', { class: 'popmenu', role: 'menu' }, ...shown.map((i) => i.sep ? h('hr', {}) : h('button', { role: 'menuitem', disabled: !!i.disabled, onclick: () => { close(); void i.onClick?.(); } },
    h('span', {}, i.label ?? ''), i.hint ? h('small', {}, i.hint) : null)));
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
  setTimeout(() => { document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', keys, true); window.addEventListener('blur', close); });
}
