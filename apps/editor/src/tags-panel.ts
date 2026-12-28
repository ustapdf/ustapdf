/*
 * Tags and reading order: the structure tree a screen reader follows, as a list. A tag's type can be changed,
 * it can be moved among the tags beside it, given alternate text, or taken away (its content stays).
 */
import { tags } from '@ustapdf/core';
import { activeDoc, app } from './app';
import { lang, t } from './i18n';
import { choiceName } from './choices';
import { ask, h, modal, run, said } from './ui';

const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);
/** the types offered first: what a tag is most often changed to */
const COMMON = ['H1', 'H2', 'H3', 'H4', 'P', 'L', 'LI', 'LBody', 'Table', 'TR', 'TH', 'TD', 'Figure', 'Caption', 'Span', 'Link', 'Note', 'Quote', 'Div', 'Sect', 'Document'];

export async function tagsDialog() {
  if (!activeDoc()) return;
  const list = h('div', { class: 'taglist', role: 'tree' });
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } });
  const act = async (id: string, args: Record<string, unknown>, keep?: string) => {
    const r = await run('edit_tag', { id, ...args }, { quiet: true });
    note.textContent = r.isError ? said('edit_tag', r) : '';
    await fill(keep ?? id);
  };
  async function fill(focus?: string) {
    const d = activeDoc();
    if (!d) return;
    let all: tags.TagInfo[];
    try { all = await tags.listTags(d.bytes); } catch {
      list.replaceChildren(h('div', { class: 'muted' }, L('Bu belge etiketli değil. Ekran okuyucular okuma sırasını etiketlerden öğrenir.', 'This document is not tagged. Screen readers take the reading order from the tags.')),
        h('button', { class: 'primary', onclick: async () => { note.textContent = L('Etiketleniyor…', 'Tagging…'); const r = await run('auto_tag', {}, { quiet: true }); note.textContent = r.isError ? said('auto_tag', r) : ''; await fill(); } }, L('Otomatik etiketle', 'Auto-tag')));
      return;
    }
    const shown = all.slice(0, 1500);
    list.replaceChildren(...shown.map((tg) => {
      const types = [...new Set([tg.type, ...COMMON])];
      const type = h('select', { 'aria-label': L('Etiket türü', 'Tag type'), onchange: () => { void act(tg.id, { type: type.value }); } }, ...types.map((x) => h('option', { value: x, selected: x === tg.type }, choiceName('edit_tag', x, lang === 'tr')))) as HTMLSelectElement;
      const btn = (label: string, title: string, fn: () => unknown) => h('button', { title, 'aria-label': title, onclick: (e: Event) => { e.stopPropagation(); void fn(); } }, label);
      // after a move the tag has the id of the place it went to
      const moved = (by: number) => { const p = tg.id.split('.'); p[p.length - 1] = String(Number(p[p.length - 1]) + by); return p.join('.'); };
      const row = h('div', { class: 'tagrow', role: 'treeitem', tabindex: '0', 'data-id': tg.id, style: { paddingLeft: `${Math.min(tg.depth, 10) * 14}px` }, onclick: (e: Event) => { if (tg.page && !(e.target as HTMLElement).closest('select, button')) app.goto(tg.page); } },
        type,
        h('span', { class: 'tagtext' }, tg.text ?? (tg.alt ? `[${tg.alt}]` : ''), tg.text && tg.alt ? h('em', {}, ` [${tg.alt}]`) : null),
        h('span', { class: 'tagpage' }, tg.page ? String(tg.page) : ''),
        btn('↑', L('Okuma sırasında yukarı', 'Earlier in the reading order'), () => act(tg.id, { move: 'up' }, moved(-1))),
        btn('↓', L('Okuma sırasında aşağı', 'Later in the reading order'), () => act(tg.id, { move: 'down' }, moved(1))),
        btn('Alt', L('Alternatif metin (ekran okuyucunun söyleyeceği)', 'Alternate text (what a screen reader says)'), async () => { const v = await ask(L('Alternatif metin', 'Alternate text'), '', tg.alt ?? ''); if (v !== null && v !== (tg.alt ?? '')) await act(tg.id, { alt: v }); }),
        btn('✕', L('Etiketi kaldır (içindekiler kalır)', 'Take the tag away (what is inside stays)'), () => act(tg.id, { unwrap: true }, tg.id.split('.').slice(0, -1).join('.'))));
      return row;
    }), ...(all.length > shown.length ? [h('div', { class: 'muted' }, L(`… ${all.length - shown.length} etiket daha`, `… ${all.length - shown.length} more tags`))] : []));
    if (focus) (list.querySelector(`[data-id="${focus}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
  }
  await fill();
  await modal(L('Etiketler ve okuma sırası', 'Tags and reading order'), h('div', { class: 'field-form tagdlg' },
    h('div', { class: 'muted', style: { fontSize: '12px' } }, L('Liste, ekran okuyucunun belgeyi okuyacağı sıradadır. Sayfanın görünüşü değişmez.', 'The list is in the order a screen reader reads the document. The look of the page does not change.')),
    list, note), [{ label: t.close, primary: true }]);
}
