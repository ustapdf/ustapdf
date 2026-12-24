/* Right-click menus: on a page (the selection, a note here, the page itself) and on a page thumbnail. */
import { app, activeDoc } from './app';
import { t } from './i18n';
import { deleteSelected, markCurrent, pagesArg } from './thumbs';
import { ask, menu, run, type MenuItem } from './ui';
import { pageAtPoint } from './viewer';
import { commentActions, pickAt } from './annot-select';
import { pictureActions } from './page-extras';
import { fromView } from './viewer';

export function mountContextMenus(viewer: HTMLElement, thumbs: HTMLElement, hooks: { print(): void; find(): void }) {
  const pageItems = (pages: string, many: boolean): MenuItem[] => [
    { label: t.rotateL, onClick: () => run('rotate_pages', { pages, angle: -90 }, { quiet: true }) },
    { label: t.rotateR, onClick: () => run('rotate_pages', { pages, angle: 90 }, { quiet: true }) },
    { label: t.duplicate, onClick: () => run('duplicate_pages', { pages }, { quiet: true }) },
    { label: t.extract, onClick: () => run('extract_pages', { pages }) },
    { label: t.del, hint: many ? undefined : 'Delete', disabled: pages.split(',').length >= (activeDoc()?.pageCount ?? 0), onClick: () => run('delete_pages', { pages }, { quiet: true }).then(() => app.selPages.clear()) },
  ];

  viewer.addEventListener('contextmenu', (e) => {
    const el = e.target as HTMLElement;
    // text boxes keep the system's own menu (cut, copy, paste)
    if (el.closest('input, textarea, select, [contenteditable]') || !activeDoc()) return;
    e.preventDefault();
    const at = pageAtPoint(e.clientX, e.clientY), sel = app.selection;
    const mark = (kind: string) => () => { const s = app.selection; if (!s) return; document.getSelection()?.removeAllRanges(); return run('highlight_text', { page: s.page, rects: s.rects, kind, color: kind === 'Highlight' ? '#ffd400' : app.color }, { quiet: true }); };
    const items: MenuItem[] = [];
    if (sel?.text.trim()) items.push(
      { label: t.ctxCopy, hint: 'Ctrl+C', onClick: () => document.execCommand('copy') },
      { label: t.ctxHighlight, onClick: mark('Highlight') }, { label: t.ctxUnderline, onClick: mark('Underline') }, { label: t.ctxStrike, onClick: mark('StrikeOut') }, { label: t.ctxSquiggly, onClick: mark('Squiggly') },
      { label: t.ctxFind, hint: 'Ctrl+F', onClick: hooks.find }, { sep: true });
    if (at) {
      const page = at.view.n;
      items.push({ label: t.ctxNote, onClick: async () => { const text = await ask(t.ctxNote, '', '', true); if (text?.trim()) await run('add_note', { page, x: at.x, y: at.y, text: text.trim(), color: '#ffd400' }, { quiet: true }); } },
        { sep: true }, ...pageItems(String(page), false), { sep: true });
    }
    items.push({ label: `${t.print}…`, hint: 'Ctrl+P', onClick: hooks.print });
    // a comment under the pointer (Select tool, no text selected): its own menu
    const { clientX, clientY } = e;
    void (async () => {
      const hit = app.tool === 'select' && !sel?.text.trim() ? await pickAt(clientX, clientY) : undefined;
      if (hit) return menu(clientX, clientY, commentActions(hit));
      // a picture of the page under the pointer: its entries come first
      const pt = at ? fromView(at.view, { x: at.x, y: at.y, width: 0, height: 0 }) : undefined;
      const pic = at && pt && !sel?.text.trim() ? await pictureActions(at.view.n, pt.x, pt.y).catch(() => []) : [];
      menu(clientX, clientY, [...pic, ...items]);
    })();
  });

  thumbs.addEventListener('contextmenu', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.thumb');
    if (!item) return;
    e.preventDefault();
    const n = Number(item.dataset.page);
    // a right-click outside the selected pages is about that page alone
    if (!app.selPages.has(n)) { app.selPages.clear(); app.selPages.add(n); markCurrent(); }
    const pages = pagesArg(), many = app.selPages.size > 1;
    menu(e.clientX, e.clientY, [
      ...pageItems(pages, many).slice(0, 4),
      { label: t.del, hint: 'Delete', disabled: app.selPages.size >= (activeDoc()?.pageCount ?? 0), onClick: () => deleteSelected() },
      { sep: true },
      { label: t.insertBlank, onClick: () => run('insert_blank_pages', { after: n }, { quiet: true }) },
      { label: `${t.print}…`, onClick: hooks.print },
    ]);
  });
}
