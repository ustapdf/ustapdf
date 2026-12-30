/*
 * Find and replace: the search box of the top bar with its options (match case, whole word, regular
 * expression), the number of matches, a list of them with the text around each, and replacing one
 * match or all of them (Ctrl+F, Ctrl+H, Enter / Shift+Enter or F3 for the next and the previous).
 */
import { callTool, finders } from '@ustapdf/core';
import { activeDoc, app } from './app';
import { ctx, ws } from './host';
import { t } from './i18n';
import { h, run, said, toast } from './ui';
import { clearMarks, flash } from './viewer';

interface Hit { page: number; text: string; context: string; start: number; rects: { x: number; y: number; width: number; height: number }[] }
const OPT = 'ustapdf.find';
const opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean } = (() => { try { const o = JSON.parse(localStorage.getItem(OPT) ?? '{}'); return { caseSensitive: o.caseSensitive === true, wholeWord: o.wholeWord === true, regex: o.regex === true }; } catch { return { caseSensitive: false, wholeWord: false, regex: false }; } })();

let input: HTMLInputElement, bar: HTMLElement, list: HTMLElement, count: HTMLElement, replaceRow: HTMLElement, replaceInput: HTMLInputElement;
/** what the search could not read: pages that are scans, and pictures on the others */
let blind: { scans?: number[]; pictures?: { page: number }[] } = {};
let hits: Hit[] = [], at = -1, done = '', pending = '', token = 0;
const signature = () => `${input.value.trim()}\u0000${opts.caseSensitive}${opts.wholeWord}${opts.regex}\u0000${activeDoc()?.id}:${activeDoc()?.version}`;

/** The text around a match with the match itself marked. */
function snippet(x: Hit): HTMLElement {
  const c = x.context.replace(/\s+/g, ' '), i = finders.fold(c).indexOf(finders.fold(x.text.replace(/\s+/g, ' ')));
  if (i < 0) return h('span', {}, c);
  return h('span', {}, c.slice(0, i), h('mark', {}, c.slice(i, i + x.text.length)), c.slice(i + x.text.length));
}

function show() {
  count.textContent = !done ? '' : hits.length ? `${at + 1} / ${hits.length}` : t.findNone;
  list.replaceChildren(...hits.slice(0, 500).map((x, i) => h('button', { class: `findhit${i === at ? ' on' : ''}`, onclick: () => go(i) }, h('small', {}, `${t.page} ${x.page}`), snippet(x))));
  if (hits.length > 500) list.append(h('div', { class: 'desc' }, t.findMore.replace('{n}', String(hits.length - 500))));
  const some = (n: number[]) => `${[...new Set(n)].slice(0, 12).join(', ')}${new Set(n).size > 12 ? '…' : ''}`;
  if (done && blind.scans?.length) list.append(h('div', { class: 'desc' }, t.findScans.replace('{pages}', some(blind.scans))));
  if (done && !hits.length && blind.pictures?.length) list.append(h('div', { class: 'desc' }, t.findPictures.replace('{pages}', some(blind.pictures.map((p) => p.page)))));
  list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  bar.classList.toggle('has-hits', list.childElementCount > 0);
}

function go(i: number) {
  if (!hits.length) return;
  at = (i + hits.length) % hits.length;
  const x = hits[at];
  app.goto(x.page, x.rects);
  setTimeout(() => { clearMarks(); for (const y of hits) flash(y.page, y.rects, true); }, 400);
  show();
}

/** Search when the text, an option or the document changed; then move by `step` (0: stay on the first match). */
async function find(step: 1 | -1 | 0) {
  const q = input.value.trim();
  if (!q || !activeDoc()) { reset(); return; }
  if (signature() !== done) {
    const mine = ++token, sig = signature();
    pending = sig;
    const r = await callTool('search_text', { query: q, limit: 2000, caseSensitive: opts.caseSensitive || undefined, wholeWord: opts.wholeWord || undefined, regex: opts.regex || undefined }, ctx);
    if (mine !== token) return;
    done = sig; pending = ''; clearMarks();
    hits = r.isError ? [] : (((r.data as { hits?: Hit[] } | undefined)?.hits) ?? []);
    blind = r.isError ? {} : (r.data as { unseen?: typeof blind } | undefined)?.unseen ?? {};
    at = -1;
    if (r.isError) { count.textContent = said('search_text', r); list.replaceChildren(); return; }
    if (!hits.length) return show();
    // start at the first match on the page in view or after it
    const from = hits.findIndex((x) => x.page >= app.page);
    return go(step === -1 ? (from < 0 ? hits.length : from) - 1 : Math.max(0, from));
  }
  if (hits.length) go(at + (step || 1));
}

function reset() { token++; hits = []; at = -1; done = ''; pending = ''; clearMarks(); show(); }

async function replaceOne() {
  const x = hits[at];
  if (!x) return void find(1);
  const xs = x.rects.map((r) => r.x), ys = x.rects.map((r) => r.y), x2 = x.rects.map((r) => r.x + r.width), y2 = x.rects.map((r) => r.y + r.height);
  const area = { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, width: Math.max(...x2) - Math.min(...xs) + 2, height: Math.max(...y2) - Math.min(...ys) + 2 };
  const r = await run('replace_text', { find: input.value.trim(), replace: replaceInput.value, pages: String(x.page), area, limit: 1, caseSensitive: opts.caseSensitive || undefined, wholeWord: opts.wholeWord || undefined, regex: opts.regex || undefined }, { quiet: true });
  if (r.isError) return;
  // the document changed: search again and stand on the match that followed
  await find(0);
  const after = hits.findIndex((y) => y.page > x.page || (y.page === x.page && y.start >= x.start + Math.max(1, replaceInput.value.length)));
  if (hits.length) go(after < 0 ? 0 : after);
}

async function replaceAll() {
  if (!input.value.trim() || !activeDoc()) return;
  const r = await run('replace_text', { find: input.value.trim(), replace: replaceInput.value, caseSensitive: opts.caseSensitive || undefined, wholeWord: opts.wholeWord || undefined, regex: opts.regex || undefined });
  if (!r.isError) await find(0);
}

export function openFind(replace = false) {
  bar.hidden = false;
  if (replace) replaceRow.hidden = false;
  const sel = app.selection?.text.trim();
  if (sel && sel.length < 80 && !sel.includes('\n')) input.value = sel;
  (replace && input.value ? replaceInput : input).focus();
  (replace && input.value ? replaceInput : input).select();
  if (input.value.trim()) void find(0);
}
export function closeFind() { bar.hidden = true; replaceRow.hidden = true; input.value = ''; reset(); }
export const findNext = (back = false) => { if (input.value.trim()) void find(back ? -1 : 1); else openFind(); };

export function mountFind(searchInput: HTMLInputElement, host: HTMLElement) {
  input = searchInput;
  const toggle = (key: keyof typeof opts, label: string, title: string) => {
    const b = h('button', { class: 'findopt', title, 'aria-label': title, 'aria-pressed': String(opts[key]), onclick: () => { opts[key] = !opts[key]; b.setAttribute('aria-pressed', String(opts[key])); localStorage.setItem(OPT, JSON.stringify(opts)); void find(0); } }, label);
    return b;
  };
  count = h('span', { class: 'findcount', 'aria-live': 'polite' });
  list = h('div', { class: 'findlist' });
  replaceInput = h('input', { type: 'text', placeholder: t.findReplaceWith, 'aria-label': t.findReplaceWith }) as HTMLInputElement;
  replaceRow = h('div', { class: 'findrow', hidden: true }, replaceInput, h('button', { onclick: () => void replaceOne() }, t.findReplace), h('button', { onclick: () => void replaceAll() }, t.findReplaceAll));
  bar = h('div', { class: 'findbar', hidden: true, role: 'search' },
    h('div', { class: 'findrow' },
      toggle('caseSensitive', 'Aa', t.findCase), toggle('wholeWord', '“ab”', t.findWord), toggle('regex', '.*', t.findRegex),
      count, h('span', { style: { flex: '1' } }),
      h('button', { title: `${t.findPrev} (Shift+Enter)`, 'aria-label': t.findPrev, onclick: () => findNext(true) }, '‹'),
      h('button', { title: `${t.findNext} (Enter)`, 'aria-label': t.findNext, onclick: () => findNext() }, '›'),
      h('button', { title: `${t.findReplace} (Ctrl+H)`, 'aria-label': t.findReplace, onclick: () => { replaceRow.hidden = !replaceRow.hidden; if (!replaceRow.hidden) replaceInput.focus(); } }, '⇄'),
      h('button', { title: t.close, 'aria-label': t.close, onclick: closeFind }, '✕')),
    replaceRow, list);
  host.append(bar);
  let timer = 0;
  input.addEventListener('focus', () => { bar.hidden = false; });
  input.addEventListener('input', () => { clearTimeout(timer); if (!input.value.trim()) return reset(); timer = window.setTimeout(() => { if (input.value.trim().length > 1) void find(0); }, 500); });
  const keys = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') { closeFind(); input.blur(); replaceInput.blur(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') { e.preventDefault(); openFind(true); return; }
    if (e.key === 'F3') { e.preventDefault(); findNext(e.shiftKey); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault(); clearTimeout(timer);
    if (e.target === replaceInput) void replaceOne(); else void find(e.shiftKey ? -1 : 1);
  };
  input.addEventListener('keydown', keys); replaceInput.addEventListener('keydown', keys);
  // another document, or a change to this one: the matches are no longer where they were
  ws.on(() => {
    const sig = signature();
    if (sig === done || sig === pending) return; // the same document as it was searched: nothing moved
    if (bar.hidden || !input.value.trim()) { hits = []; at = -1; done = ''; show(); } else void find(0);
  });
  show();
}
