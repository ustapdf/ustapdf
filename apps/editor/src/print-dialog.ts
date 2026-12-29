/*
 * UstaPDF's own print window (desktop): printer, copies, pages, paper, scaling, pages per sheet,
 * double-sided, colour, and a preview of every sheet exactly as it will be sent to the printer.
 */
import { app, desktop } from './app';
import { t } from './i18n';
import { commentPages, drawSheet, jobSizes, printSheets, type PrintJob } from './print';
import { cleanSettings, layoutSheets, PAPERS, PER_SHEET, pickPages, type PrintSettings, type Sheet } from './print-plan';
import { h, toast } from './ui';

const KEY = 'ustapdf.print';
const mm = (pt: number) => Math.round((pt * 25.4) / 72);

function saved(): PrintSettings {
  let x: unknown;
  try { x = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* not ours any more */ }
  // which pages and how many copies belong to one job, not to the next one
  return { ...cleanSettings(x), copies: 1, range: 'all', custom: '', subset: 'all', reverse: false, summary: false };
}

export async function printDialog(job: PrintJob): Promise<void> {
  const printers = await desktop!.printers!().catch(() => []);
  const s = saved();
  if (!printers.some((p) => p.name === s.printer)) s.printer = (printers.find((p) => p.isDefault) ?? printers[0])?.name ?? '';
  const total = job.sizes.length;
  let sheets: Sheet[] = [], index = 0, token = 0, timer = 0, sending = false;

  const select = <T extends string | number>(value: T, options: [T, string][], set: (v: T) => void) => {
    const el = h('select', { onchange: () => { set(options[el.selectedIndex][0]); changed(); } }, ...options.map(([, label]) => h('option', {}, label)));
    el.selectedIndex = Math.max(0, options.findIndex(([v]) => v === value));
    return el;
  };
  const number = (value: number, min: number, max: number, set: (v: number) => void) => {
    const el = h('input', { type: 'number', min: String(min), max: String(max), value: String(value), oninput: () => { const v = Number(el.value); if (Number.isFinite(v) && v >= min && v <= max) { set(v); changed(); } } });
    return el;
  };
  const tick = (label: string, on: boolean, set: (v: boolean) => void) => {
    const el = h('input', { type: 'checkbox', checked: on, onchange: () => { set(el.checked); changed(); } });
    return h('label', { class: 'pcheck' }, el, label);
  };
  const row = (label: string, ...controls: (HTMLElement | string)[]) => h('div', { class: 'prow' }, h('span', { class: 'plabel' }, label), h('div', { class: 'pctl' }, ...controls));

  const printer = select(s.printer, printers.map((p) => [p.name, p.label] as [string, string]), (v) => { s.printer = v; });
  const copies = number(s.copies, 1, 999, (v) => { s.copies = Math.round(v); });
  const collate = tick(t.printCollate, s.collate, (v) => { s.collate = v; });
  const custom = h('input', { type: 'text', placeholder: '1-3, 5', value: s.custom, oninput: () => { s.custom = custom.value; s.range = 'custom'; range.selectedIndex = 2; changed(); } });
  const range = select(s.range, [['all', `${t.printAll} (${total})`], ['current', `${t.printCurrent} (${app.page})`], ['custom', t.printRange]], (v) => { s.range = v; if (v === 'custom') custom.focus(); });
  const subset = select(s.subset, [['all', t.printSubsetAll], ['odd', t.printOdd], ['even', t.printEven]], (v) => { s.subset = v; });
  const reverse = tick(t.printReverse, s.reverse, (v) => { s.reverse = v; });
  const paper = select(s.paper, [...Object.entries(PAPERS).map(([k, [w, hh]]) => [k, `${k} (${Math.round(w)} × ${Math.round(hh)} mm)`] as [PrintSettings['paper'], string]), ['own', t.printPaperOwn]], (v) => { s.paper = v; });
  const orientation = select(s.orientation, [['auto', t.printAuto], ['portrait', t.printPortrait], ['landscape', t.printLandscape]], (v) => { s.orientation = v; });
  const percent = number(s.percent, 10, 1000, (v) => { s.percent = Math.round(v); });
  const scale = select(s.scale, [['fit', t.printFit], ['shrink', t.printShrink], ['actual', t.printActual], ['custom', t.printCustom], ['poster', t.printPoster]], (v) => { s.scale = v; if (v === 'poster' && s.percent <= 100) { s.percent = 200; percent.value = '200'; } });
  const perSheet = select(s.perSheet, PER_SHEET.map((n) => [n, String(n)] as [number, string]), (v) => { s.perSheet = v; });
  const margin = number(s.margin, 0, 30, (v) => { s.margin = v; });
  const duplex = select(s.duplex, [['simplex', t.printOneSided], ['long', t.printLongEdge], ['short', t.printShortEdge]], (v) => { s.duplex = v; });
  const color = select(s.gray ? 'gray' : 'color', [['color', t.printColorOn], ['gray', t.printGray]], (v) => { s.gray = v === 'gray'; });
  // the comment summary is typeset the first time it is asked for
  let tailAsked = false, closed = false;
  const summary = tick(t.printSummary, false, (v) => {
    s.summary = v;
    if (!v || tailAsked) return;
    tailAsked = true;
    void commentPages(job).then((tail) => {
      if (closed) return tail?.close();
      job.tail = tail;
      if (!tail) { s.summary = false; (summary.firstChild as HTMLInputElement).checked = false; (summary.firstChild as HTMLInputElement).disabled = true; summary.title = t.printNoComments; toast(t.printNoComments); }
      changed();
    }).catch(() => { tailAsked = false; });
  });
  const quality = select(s.quality, [[150, t.printDraft], [200, t.printNormal], [300, t.printHigh]], (v) => { s.quality = v; });

  const paperBox = h('div', { class: 'ppaper' });
  const info = h('span', { class: 'pinfo' });
  const note = h('div', { class: 'pnote' });
  const prev = h('button', { title: t.prevPage, 'aria-label': t.prevPage, onclick: () => { index--; draw(); } }, '‹');
  const next = h('button', { title: t.nextPage, 'aria-label': t.nextPage, onclick: () => { index++; draw(); } }, '›');
  const go = h('button', { class: 'primary', onclick: () => { void send('printer'); } }, t.print);
  const system = h('button', { onclick: () => { void send('system'); } }, t.printSystem);

  const close = () => { token++; clearTimeout(timer); window.removeEventListener('keydown', keys, true); bg.remove(); closed = true; job.tail?.close(); };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!sending) close(); }
    else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement) && !go.disabled) { e.preventDefault(); e.stopPropagation(); void send('printer'); }
  };

  /** Lay the job out again after a setting changed, then show the sheet in view. */
  function changed() {
    const own = s.paper === 'own';
    orientation.disabled = own; perSheet.disabled = own; margin.disabled = own;
    scale.disabled = own || s.perSheet > 1;
    percent.disabled = scale.disabled || (s.scale !== 'custom' && s.scale !== 'poster');
    (collate.firstChild as HTMLInputElement).disabled = s.copies < 2;
    custom.classList.remove('bad');
    const picked = pickPages(s, total, app.page);
    if (!picked) custom.classList.add('bad');
    // the summary's pages follow the chosen pages, whatever the range
    const withTail = picked?.length && s.summary && job.tail ? [...picked, ...job.tail.sizes.map((_, i) => total + i + 1)] : picked;
    sheets = withTail?.length ? layoutSheets(jobSizes(job), withTail, s) : [];
    note.textContent = !printers.length ? t.printNoPrinters : !picked ? t.printRangeBad : !picked.length ? t.printNothing : '';
    go.disabled = sending || !sheets.length || !s.printer;
    system.disabled = sending || !sheets.length;
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ }
    clearTimeout(timer);
    timer = window.setTimeout(draw, 120);
  }

  async function draw() {
    const mine = ++token;
    index = Math.min(Math.max(0, index), Math.max(0, sheets.length - 1));
    prev.disabled = index <= 0; next.disabled = index >= sheets.length - 1;
    const sheet = sheets[index];
    if (!sheet) { paperBox.replaceChildren(); info.textContent = ''; return; }
    info.textContent = `${t.printSheetOf.replace('{n}', String(index + 1)).replace('{total}', String(sheets.length))} · ${mm(sheet.width)} × ${mm(sheet.height)} mm`;
    const box = paperBox.parentElement!.getBoundingClientRect();
    const k = Math.min((box.width - 24) / sheet.width, (box.height - 24) / sheet.height);
    try {
      const canvas = await drawSheet(job, sheet, k * Math.min(2, window.devicePixelRatio || 1), s.gray, false);
      if (mine !== token) return;
      canvas.style.width = `${Math.floor(sheet.width * k)}px`; canvas.style.height = `${Math.floor(sheet.height * k)}px`;
      paperBox.replaceChildren(canvas);
    } catch { if (mine === token) paperBox.replaceChildren(); }
  }

  async function send(how: 'printer' | 'system') {
    if (sending || !sheets.length) return;
    sending = true; changed();
    const count = sheets.length, name = printers.find((p) => p.name === s.printer)?.label ?? s.printer;
    const ok = await printSheets(job, sheets, s, how);
    sending = false;
    if (!ok) return changed();
    close();
    if (how === 'printer') toast(`✓ ${t.printSent.replace('{printer}', name).replace('{sheets}', String(count))}`, false, 6000);
  }

  const bg = h('div', { class: 'modal-bg', onclick: (e: MouseEvent) => { if (e.target === bg && !sending) close(); } },
    h('div', { class: 'modal printdlg', role: 'dialog', 'aria-label': t.print },
      h('strong', {}, t.print),
      h('div', { class: 'pcols' },
        h('div', { class: 'pset' },
          row(t.printPrinter, printer),
          row(t.printCopies, copies, collate),
          row(t.printPages, range, custom),
          row(t.printSubset, subset, reverse),
          row('', summary),
          row(t.printPaper, paper),
          row(t.printOrientation, orientation),
          row(t.printScale, scale, percent, '%'),
          row(t.printPerSheet, perSheet),
          row(t.printMargin, margin, 'mm'),
          row(t.printDuplex, duplex),
          row(t.printColor, color),
          row(t.printQuality, quality),
          note),
        h('div', { class: 'pview' },
          h('div', { class: 'pstage' }, paperBox),
          h('div', { class: 'pnav' }, prev, info, next))),
      h('div', { class: 'row pbtns' }, system, h('span', { style: { flex: '1' } }), h('button', { onclick: () => { if (!sending) close(); } }, t.close), go)));
  document.body.append(bg);
  window.addEventListener('keydown', keys, true);
  changed();
  (printers.length ? printer : system).focus();
}
