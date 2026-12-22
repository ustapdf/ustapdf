/* Icon bar at the left edge: page thumbnails, bookmarks, comments, attachments, 3D models. */
import { activeDoc } from './app';
import { t } from './i18n';
import { docSection, type DocSection } from './panels';
import { h, icon } from './ui';

type Left = 'pages' | DocSection;
const ITEMS: [Left, string, string][] = [
  ['pages', 'pages', t.pages], ['outline', 'outline', t.outline], ['annotations', 'note', t.annotations],
  ['attachments', 'add_attachment', t.attachments], ['models', 'model3d', t.models3d],
];

let current: Left = ITEMS.some(([k]) => k === localStorage.getItem('ustapdf.left')) ? localStorage.getItem('ustapdf.left') as Left : 'pages';
let main: HTMLElement;
let pane: HTMLElement;
let shownKey = '';
let setOpen: (open: boolean) => void;
const buttons = new Map<Left, HTMLElement>();

export function mountLeft(bar: HTMLElement, paneEl: HTMLElement, mainEl: HTMLElement, open: (open: boolean) => void) {
  main = mainEl; pane = paneEl; setOpen = open;
  bar.replaceChildren(...ITEMS.map(([k, ic, title]) => {
    const b = h('button', { class: 'lbtn', title, 'aria-label': title, onclick: () => { if (k === current && isOpen()) setOpen(false); else showLeft(k); } }, icon(ic));
    buttons.set(k, b);
    return b;
  }));
  main.dataset.left = current;
  syncLeft();
}

const isOpen = () => !main.classList.contains('nothumbs');

export function showLeft(k: Left) {
  current = k;
  localStorage.setItem('ustapdf.left', k);
  main.dataset.left = k;
  setOpen(true);
}

export function syncLeft() {
  for (const [k, b] of buttons) b.setAttribute('aria-pressed', String(k === current && isOpen()));
  void refreshLeft();
}

export async function refreshLeft() {
  if (current === 'pages' || !isOpen()) return;
  const d = activeDoc();
  const key = `${current}:${d?.id}:${d?.version}`;
  if (key === shownKey) return;
  shownKey = key;
  const el = d ? await docSection(current, d) : h('div', { class: 'desc' }, '—');
  if (key === shownKey) pane.replaceChildren(el);
}
