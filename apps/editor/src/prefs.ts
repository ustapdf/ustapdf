/* Preferences: one window for the settings that were spread over the program. Each is kept in this browser's storage on this computer. */
import { app, desktop } from './app';
import { ctx } from './host';
import { lang, languages, setLanguage, t } from './i18n';
import { unitOf, type Unit } from './units';
import { h, modal } from './ui';

export type Theme = 'system' | 'light' | 'dark';
export const theme = (): Theme => { const v = localStorage.getItem('ustapdf.theme'); return v === 'light' || v === 'dark' ? v : 'system'; };
export const unit = (): Unit => unitOf(localStorage.getItem('ustapdf.unit'));
export const author = (): string => (localStorage.getItem('ustapdf.author') ?? '').trim();

/** Put the saved preferences into effect (at start-up and after the window is closed with OK). */
export function applyPrefs() {
  const th = theme();
  if (th === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = th;
  ctx.author = author() || undefined;
  app.viewChanged();
}

export function showPrefs() {
  if (document.querySelector('.prefs')) return;
  const set = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* full or private */ } };
  const row = (label: string, control: HTMLElement, hint?: string) => h('label', { class: 'prefrow' }, h('span', {}, label), control, hint ? h('small', {}, hint) : null);
  const select = (value: string, options: [string, string][]) => { const el = h('select', {}, ...options.map(([v, text]) => h('option', { value: v, selected: v === value }, text))) as HTMLSelectElement; return el; };
  const check = (on: boolean) => h('input', { type: 'checkbox', checked: on }) as HTMLInputElement;

  const language = select(lang, Object.entries(languages).sort((a, b) => a[1].meta.name.localeCompare(b[1].meta.name)).map(([code, l]) => [code, l.meta.name]));
  const themeSel = select(theme(), [['system', t.prefThemeSystem], ['light', t.prefThemeLight], ['dark', t.prefThemeDark]]);
  const unitSel = select(unit(), [['mm', t.prefUnitMm], ['in', t.prefUnitIn], ['pt', t.prefUnitPt]]);
  const name = h('input', { type: 'text', value: author(), placeholder: 'UstaPDF', maxLength: 80 }) as HTMLInputElement;
  const drawAs = select(localStorage.getItem('ustapdf.drawAs') === 'page' ? 'page' : 'annot', [['annot', t.prefDrawAnnot], ['page', t.prefDrawPage]]);
  const embed = check(localStorage.getItem('ustapdf.embedFonts') === '1');
  const backup = check(localStorage.getItem('ustapdf.backup') !== '0');
  const restore = check(localStorage.getItem('ustapdf.restore') === '1');
  const updates = check(localStorage.getItem('ustapdf.updates') === 'on');
  const askDefault = check(localStorage.getItem('ustapdf.default.never') !== '1');

  const body = h('div', { class: 'prefs' },
    h('h4', {}, t.prefGeneral),
    row(t.prefLanguage, language),
    row(t.prefTheme, themeSel),
    row(t.prefUnit, unitSel, t.prefUnitHint),
    h('h4', {}, t.prefEditing),
    row(t.prefAuthor, name, t.prefAuthorHint),
    row(t.prefDrawAs, drawAs, t.prefDrawHint),
    row(t.prefEmbed, embed, t.prefEmbedHint),
    ...(desktop ? [
      h('h4', {}, t.prefFiles),
      row(t.prefBackup, backup, t.prefBackupHint),
      row(t.prefRestore, restore),
      ...(desktop.updateCheck ? [row(t.prefUpdates, updates, t.prefUpdatesHint)] : []),
      ...(desktop.defaultStatus ? [row(t.prefAskDefault, askDefault)] : []),
    ] : []));
  void modal(t.prefTitle, body, [
    { label: t.close },
    { label: t.prefSave, primary: true, onClick: () => {
      set('ustapdf.theme', themeSel.value === 'system' ? null : themeSel.value);
      set('ustapdf.unit', unitSel.value === 'mm' ? null : unitSel.value);
      set('ustapdf.author', name.value.trim() || null);
      set('ustapdf.drawAs', drawAs.value === 'page' ? 'page' : null);
      const embedWas = localStorage.getItem('ustapdf.embedFonts') === '1';
      set('ustapdf.embedFonts', embed.checked ? '1' : null);
      if (desktop) {
        set('ustapdf.backup', backup.checked ? null : '0');
        set('ustapdf.restore', restore.checked ? '1' : null);
        if (desktop.updateCheck) set('ustapdf.updates', updates.checked ? 'on' : 'off');
        if (desktop.defaultStatus) set('ustapdf.default.never', askDefault.checked ? null : '1');
      }
      applyPrefs();
      // the language and font embedding are read once at start: the page is loaded again
      if (language.value !== lang) setLanguage(language.value);
      else if (embedWas !== embed.checked) location.reload();
    } },
  ]);
}
