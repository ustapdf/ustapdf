/*
 * Comparing two documents: what differs, in the user's own language, and where. The pages are compared
 * as pictures and the text line by line; a page that differs can be opened with its changed places marked.
 */
import { restrictionsOf, type Rect, type ToolResult } from '@ustapdf/core';
import { activeDoc, app } from './app';
import { ws } from './host';
import { lang } from './i18n';
import { h, modal, run, toast } from './ui';
import { flash } from './viewer';

export interface VisualPage { page: number; changedPercent: number; regions: Rect[]; sizeDiffers?: boolean; onlyIn?: 'a' | 'b' }
export interface TextDiff { added: number; removed: number; unchanged: number; changes: { page?: string; op: '+' | '-'; text: string }[] }
export interface CompareSummary { same: boolean; title: string; lines: string[]; changed: VisualPage[] }

const differs = (p: VisualPage) => p.changedPercent > 0 || !!p.onlyIn || !!p.sizeDiffers;

/** The result in words. text: undefined when the text could not be compared (a document that does not allow copying). */
export function compareSummary(pages: VisualPage[], text: TextDiff | undefined, tr: boolean): CompareSummary {
  const changed = pages.filter(differs);
  const textDiffers = !!text && text.added + text.removed > 0;
  const same = !changed.length && !textDiffers;
  const n = pages.length;
  const lines: string[] = [];
  if (same) {
    lines.push(tr
      ? `${n} sayfa görüntü olarak${text ? ` ve ${text.unchanged} metin satırı tek tek` : ''} karşılaştırıldı; iki belgenin görünümü${text ? ' ve metni' : ''} aynı.`
      : `${n} page(s) were compared as pictures${text ? ` and ${text.unchanged} lines of text one by one` : ''}; the two documents look${text ? ' and read' : ''} the same.`);
    lines.push(tr
      ? 'Dosyaların boyutu yine de farklı olabilir: oluşturma saati gibi sayfada görünmeyen bilgiler karşılaştırılmaz.'
      : 'The files may still differ in size: information that does not show on the page, such as the creation time, is not compared.');
  } else {
    lines.push(changed.length
      ? (tr ? `Görünüm: ${n} sayfanın ${changed.length} tanesi farklı.` : `Appearance: ${changed.length} of ${n} page(s) differ.`)
      : (tr ? `Görünüm: ${n} sayfanın hepsi aynı görünüyor.` : `Appearance: all ${n} page(s) look the same.`));
    if (text) {
      lines.push(textDiffers
        ? (tr ? `Metin: ikinci belgede ${text.added} satır eklenmiş, ${text.removed} satır kaldırılmış; ${text.unchanged} satır aynı.` : `Text: the second document has ${text.added} line(s) added and ${text.removed} removed; ${text.unchanged} are the same.`)
        : (tr ? `Metin: ${text.unchanged} satırın hepsi aynı; fark yalnızca görünümde (resim, renk, yerleşim).` : `Text: all ${text.unchanged} lines are the same; the difference is in appearance only (pictures, colours, layout).`));
    }
  }
  if (!text) lines.push(tr ? 'Metin karşılaştırılamadı: belgelerden biri içeriğinin kopyalanmasına izin vermiyor.' : 'The text could not be compared: one of the documents does not allow copying its content.');
  return { same, title: same ? (tr ? '✓ Fark bulunamadı' : '✓ No differences found') : (tr ? 'Belgeler farklı' : 'The documents differ'), lines, changed };
}

/** What one differing page is called in the list. */
export function pageLine(p: VisualPage, tr: boolean): string {
  const head = tr ? `Sayfa ${p.page}` : `Page ${p.page}`;
  if (p.onlyIn) return `${head}: ${tr ? `yalnızca ${p.onlyIn === 'a' ? 'birinci' : 'ikinci'} belgede var` : `only in the ${p.onlyIn === 'a' ? 'first' : 'second'} document`}`;
  const parts = [tr ? `yüzde ${p.changedPercent} değişmiş` : `${p.changedPercent}% changed`, tr ? `${p.regions.length} yer` : `${p.regions.length} place(s)`];
  if (p.sizeDiffers) parts.push(tr ? 'sayfa boyutu farklı' : 'page size differs');
  return `${head}: ${parts.join(', ')}`;
}

/** Runs of neighbouring pages that only one of the documents has. */
export function onlyRuns(pages: VisualPage[]): { side: 'a' | 'b'; from: number; to: number; first: VisualPage }[] {
  const runs: { side: 'a' | 'b'; from: number; to: number; first: VisualPage }[] = [];
  for (const p of pages) {
    if (!p.onlyIn) continue;
    const last = runs[runs.length - 1];
    if (last && last.side === p.onlyIn && last.to === p.page - 1) last.to = p.page;
    else runs.push({ side: p.onlyIn, from: p.page, to: p.page, first: p });
  }
  return runs;
}

/** Open the second document at a page, with the changed places marked until another document is shown. */
async function showPlace(docId: string, p: VisualPage) {
  if (activeDoc()?.id !== docId) ws.activate(docId, 'ui');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (activeDoc()?.id === docId && document.querySelectorAll('.page').length >= p.page) break;
  }
  app.goto(p.page, p.regions.length ? p.regions : undefined);
  if (p.regions.length) flash(p.page, p.regions, true);
}

/** Compare two open documents and show the result. */
export async function compareDocs(aId: string, bId: string) {
  const tr = lang === 'tr';
  const A = ws.list().find((d) => d.id === aId), B = ws.list().find((d) => d.id === bId);
  if (!A || !B) return;
  toast(tr ? 'Belgeler karşılaştırılıyor…' : 'Comparing the documents…', false, 20000);
  const v = await run('compare_visual', { a: aId, b: bId }, { quiet: true });
  if (v.isError) return;
  // a document whose author does not allow copying: its text is not compared, and no password is asked for
  let x: ToolResult | undefined;
  if (restrictionsOf(A.bytes)?.copying !== false && restrictionsOf(B.bytes)?.copying !== false) {
    x = await run('compare_documents', { a: aId, b: bId }, { quiet: true });
    if (x.isError) x = undefined;
  }
  document.querySelector('.toast')?.remove();
  const pages = ((v.data as any)?.pages ?? []) as VisualPage[];
  const text = x?.data as TextDiff | undefined;
  const s = compareSummary(pages, text, tr);

  const out = h('div', { class: 'compare-out' }), urls: string[] = [];
  out.append(h('div', { class: `cmp-head${s.same ? ' same' : ''}` }, h('strong', {}, s.title), ...s.lines.map((l) => h('p', {}, l))));
  out.append(h('div', { class: 'cmp-names' },
    h('span', {}, `${tr ? '1. belge' : 'Document 1'}: ${A.name}`), h('span', {}, `${tr ? '2. belge' : 'Document 2'}: ${B.name}`)));

  if (s.changed.length) {
    const list = h('div', { class: 'cmp-pages' }, h('h4', {}, tr ? 'Farklı sayfalar' : 'Pages that differ'),
      h('p', { class: 'muted' }, tr ? 'Bir sayfaya tıklayın: ikinci belgede açılır, değişen yerler sarı ile işaretlenir.' : 'Click a page: it opens in the second document with the changed places marked in yellow.'));
    const shown = s.changed.filter((p) => !p.onlyIn && p.changedPercent > 0).slice(0, (v.images ?? []).length);
    const row = (label: string, target: string, p: VisualPage) => h('button', { onclick: () => { (out.closest('.modal-bg') as HTMLElement | null)?.click(); void showPlace(target, p); } }, label);
    for (const p of s.changed.filter((q) => !q.onlyIn)) {
      const item = h('div', { class: 'cmp-page' }, row(pageLine(p, tr), bId, p));
      const i = shown.indexOf(p);
      if (i >= 0) {
        const img = v.images![i];
        urls.push(URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mimeType })));
        item.append(h('img', { src: urls[urls.length - 1], alt: pageLine(p, tr) }));
      }
      list.append(item);
    }
    // pages that only one document has: one line for each run of them
    for (const g of onlyRuns(s.changed)) {
      const where = g.from === g.to ? `${g.from}` : `${g.from}–${g.to}`;
      const label = tr ? `${g.from === g.to ? 'Sayfa' : 'Sayfalar'} ${where}: yalnızca ${g.side === 'a' ? 'birinci' : 'ikinci'} belgede var` : `Page${g.from === g.to ? '' : 's'} ${where}: only in the ${g.side === 'a' ? 'first' : 'second'} document`;
      list.append(h('div', { class: 'cmp-page' }, row(label, g.side === 'a' ? aId : bId, g.first)));
    }
    if (shown.length) {
      list.append(h('p', { class: 'cmp-legend' },
        h('span', { class: 'cmp-red' }, '■'), tr ? ' yalnızca 1. belgede olan (kaldırılmış)   ' : ' only in document 1 (removed)   ',
        h('span', { class: 'cmp-green' }, '■'), tr ? ' 2. belgede eklenen' : ' added in document 2'));
    }
    out.append(list);
  }

  if (text?.changes.length) {
    const sec = h('div', { class: 'cmp-text' }, h('h4', {}, tr ? 'Metin farkları' : 'Text differences'));
    const MAX = 80;
    for (const c of text.changes.slice(0, MAX)) {
      const [side, pg] = (c.page ?? '').split(':');
      const where = `${side === 'A' ? '1' : '2'}. ${tr ? 'belge, s.' : 'doc, p.'} ${pg ?? '?'}`;
      sec.append(h('div', { class: `cmp-line ${c.op === '+' ? 'add' : 'del'}` }, h('span', { class: 'cmp-op' }, c.op === '+' ? (tr ? 'eklendi' : 'added') : (tr ? 'kaldırıldı' : 'removed')), h('span', { class: 'cmp-where' }, where), h('span', {}, c.text)));
    }
    const all = text.added + text.removed;
    if (all > MAX) sec.append(h('p', { class: 'muted' }, tr ? `… ve ${all - MAX} satır daha.` : `… and ${all - MAX} more line(s).`));
    out.append(sec);
  }
  await modal(tr ? 'Karşılaştırma sonucu' : 'Comparison result', out, [{ label: tr ? 'Kapat' : 'Close', primary: true }]);
  urls.forEach((u) => URL.revokeObjectURL(u));
}

/** With two documents open, compare them; with more, ask which two. Resolves to false when fewer than two are open. */
export async function compareOpen(): Promise<boolean> {
  const docs = ws.list();
  if (docs.length < 2) return false;
  if (docs.length === 2) { await compareDocs(docs[0].id, docs[1].id); return true; }
  const tr = lang === 'tr';
  const select = (chosen: string) => h('select', {}, ...docs.map((d) => h('option', { value: d.id, selected: d.id === chosen }, d.name))) as HTMLSelectElement;
  const active = ws.activeId ?? docs[0].id;
  const first = select(docs.find((d) => d.id !== active)!.id), second = select(active);
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } }, tr ? 'İkinci belge yeni sürüm sayılır: "eklendi" onda olanı, "kaldırıldı" yalnızca birincide olanı gösterir.' : 'The second document counts as the newer one: "added" is what it has, "removed" what only the first has.');
  let go = false;
  await modal(tr ? 'Hangi iki belge karşılaştırılsın?' : 'Which two documents?', h('div', { class: 'field-form' },
    h('label', {}, tr ? '1. belge (eski)' : 'Document 1 (older)', first), h('label', {}, tr ? '2. belge (yeni)' : 'Document 2 (newer)', second), note), [
    { label: tr ? 'Kapat' : 'Close' },
    { label: tr ? 'Karşılaştır' : 'Compare', primary: true, onClick: () => { if (first.value === second.value) { note.textContent = tr ? 'İki farklı belge seçin.' : 'Choose two different documents.'; return false; } go = true; } },
  ]);
  if (go) await compareDocs(first.value, second.value);
  return true;
}
