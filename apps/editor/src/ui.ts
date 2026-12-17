import { callTool, ToolResult } from '@ustapdf/core';
import { ctx } from './host';
import { t } from './i18n';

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
export function toast(msg: string, err = false, ms = 3200) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: `toast${err ? ' err' : ''}` }, msg);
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
export async function run(name: string, args: Record<string, unknown>, o: { quiet?: boolean } = {}): Promise<ToolResult> {
  busy(true);
  try {
    const r = await callTool(name, args, ctx);
    if (r.isError) toast(r.text, true);
    else if (!o.quiet) toast(r.text.split('\n')[0].replace(/^✓\s*/, '✓ '));
    return r;
  } finally {
    busy(false);
  }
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

export async function ask(title: string, placeholder = '', initial = '', multiline = false): Promise<string | null> {
  const input = multiline
    ? h('textarea', { placeholder, rows: 4, style: { width: '420px' } }, initial) as HTMLTextAreaElement
    : h('input', { placeholder, value: initial, style: { width: '420px' } }) as HTMLInputElement;
  let value: string | null = null;
  if (!multiline) input.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') { value = input.value; (document.querySelector('.modal-bg') as HTMLElement)?.click(); } });
  await modal(title, input, [{ label: t.close }, { label: t.done, primary: true, onClick: () => { value = input.value; } }]);
  return value;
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
  select: '<path d="M5 3l14 8-6 2-3 6z"/>',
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
  whiteout: '<rect x="4" y="7" width="16" height="10" rx="1" fill="currentColor" fill-opacity=".15"/><path d="M8 12h8"/>',
  redact: '<rect x="4" y="8" width="16" height="8" fill="currentColor"/>',
  link: '<path d="M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1"/>',
  stamp: '<path d="M9 4h6l-1 7h4v4H6v-4h4zM5 20h14"/>',
  model3d: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  eraser: '<path d="M16 3l5 5-11 11H5l-2-2z"/><path d="M9 8l7 7"/>',
  rotl: '<path d="M4 4v5h5"/><path d="M4.5 9A8 8 0 1112 20"/>',
  rotr: '<path d="M20 4v5h-5"/><path d="M19.5 9A8 8 0 1012 20"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="1"/><path d="M16 8V4H4v12h4"/>',
  plus: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 10v7M9 13.5h7"/>',
  insert: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 9v8M9.5 14l3 3 3-3"/>',
  extract: '<path d="M6 3h9l4 4v14H6z"/><path d="M12.5 17V9M9.5 12l3-3 3 3"/>',
  form: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h8M8 17h4"/>',
};

export function icon(name: string) {
  return h('span', { html: `<svg viewBox="0 0 24 24">${ICONS[name] ?? ''}</svg>` });
}
