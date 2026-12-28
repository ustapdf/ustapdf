/* Workflows tab: saved workflows (shared with the MCP server on the desktop), recording, import / export. */
import { parseWorkflowFile, resolveParams, runBatch, serializeWorkflows, substitute, toolMap, zipFiles, type BatchResult, type Workflow, type WorkflowStep } from '@ustapdf/core';
import { activeDoc, desktop, type WatchInfo } from './app';
import { ctx, download } from './host';
import { lang, toolTitle } from './i18n';
import { recorder } from './recorder';
import { fileBytes, h, modal, pickFiles, run, toast } from './ui';

const L = lang === 'tr' ? {
  tab: 'Akışlar',
  intro: 'Sık yaptığınız işlemleri bir kez kaydedin, sonra tek tıkla herhangi bir belgeye uygulayın. Claude da (MCP) aynı akışları kullanabilir.',
  record: '● Kaydı başlat', stopSave: '■ Durdur ve kaydet', cancel: 'Vazgeç',
  recording: (n: number) => `Kaydediliyor: ${n} adım. Araçları normal kullanın; Geri al son adımı da siler.`,
  nothing: 'Hiç adım kaydedilmedi.', name: 'Ad', desc: 'Açıklama (isteğe bağlı)', saveTitle: 'İş akışını kaydet',
  empty: 'Henüz kayıtlı iş akışı yok. "Kaydı başlat" ile oluşturun ya da AI asistandan isteyin: "bu adımları iş akışı olarak kaydet".',
  run: 'Çalıştır', del: 'Sil', exp: 'Dışa aktar', imp: 'İçe aktar', expAll: 'Tümünü dışa aktar',
  noDoc: 'Önce bir belge açın.', confirmDel: (n: string) => `"${n}" silinsin mi?`, yes: 'Sil', no: 'Vazgeç',
  exists: (n: string) => `"${n}" zaten var. Üzerine yazılsın mı?`, overwrite: 'Üzerine yaz',
  imported: (n: number) => `${n} iş akışı içe aktarıldı`, steps: 'adım', where: 'Konum',
  whereDesktop: 'Masaüstü uygulamasıyla Claude (MCP) aynı dosyayı kullanır.', whereBrowser: 'Bu tarayıcıda saklanır.',
  batch: 'Çok dosyaya uygula…', batchTitle: (n: string) => `"${n}" — çok dosyaya uygula`,
  batchProgress: (i: number, n: number, f: string) => `${i}/${n} işleniyor: ${f}`, batchDone: (ok: number, n: number) => `${ok}/${n} dosya işlendi`,
  pickOut: 'Çıktı klasörünü seçin', saveTo: 'Klasöre kaydet…', downloadZip: 'ZIP olarak indir', download: 'İndir', openFolder: 'Klasörü aç',
  savedTo: (n: number, f: string) => `${n} dosya kaydedildi: ${f}`, naming: 'Çıktı adı ({name}, {n}, {date})',
  original: 'Orijinal dosyalara dokunulmaz; sonuçlar yeni dosyalara yazılır.',
  watches: 'İzlenen klasörler', watchAdd: 'Klasör izle…', watchTitle: 'Klasörü izle',
  watchIntro: 'Klasöre düşen her PDF seçilen iş akışından geçer; sonuç çıktı klasörüne yazılır, orijinal "processed" (hatalıysa "failed") alt klasörüne taşınır. UstaPDF açıkken çalışır.',
  watchFolder: 'İzlenecek klasör', watchOutput: 'Çıktı klasörü (boşsa: ustapdf-out alt klasörü)', choose: 'Seç…', workflow: 'İş akışı',
  pause: 'Durdur', resume: 'Başlat', paused: 'durduruldu', active: 'izleniyor', stats: (p: number, f: number) => `${p} işlendi, ${f} hatalı`,
  watchDone: (f: string) => `İşlendi: ${f}`, watchFail: (f: string, e: string) => `İşlenemedi: ${f} — ${e}`, needWorkflow: 'Önce bir iş akışı kaydedin.',
  noWorkflow: (n: string) => `"${n}" adlı iş akışı yok`,
} : {
  tab: 'Workflows',
  intro: 'Record the steps you repeat once, then apply them to any document with one click. Claude (MCP) can use the same workflows.',
  record: '● Start recording', stopSave: '■ Stop and save', cancel: 'Cancel',
  recording: (n: number) => `Recording: ${n} step(s). Use the tools as usual; Undo also removes the last step.`,
  nothing: 'No steps were recorded.', name: 'Name', desc: 'Description (optional)', saveTitle: 'Save workflow',
  empty: 'No saved workflows yet. Use "Start recording", or ask the AI assistant: "save these steps as a workflow".',
  run: 'Run', del: 'Delete', exp: 'Export', imp: 'Import', expAll: 'Export all',
  noDoc: 'Open a document first.', confirmDel: (n: string) => `Delete "${n}"?`, yes: 'Delete', no: 'Cancel',
  exists: (n: string) => `"${n}" already exists. Replace it?`, overwrite: 'Replace',
  imported: (n: number) => `${n} workflow(s) imported`, steps: 'steps', where: 'Location',
  whereDesktop: 'The desktop app and Claude (MCP) share one file.', whereBrowser: 'Stored in this browser.',
  batch: 'Apply to many files…', batchTitle: (n: string) => `"${n}" — apply to many files`,
  batchProgress: (i: number, n: number, f: string) => `Processing ${i}/${n}: ${f}`, batchDone: (ok: number, n: number) => `${ok}/${n} file(s) processed`,
  pickOut: 'Choose the output folder', saveTo: 'Save to folder…', downloadZip: 'Download as ZIP', download: 'Download', openFolder: 'Open folder',
  savedTo: (n: number, f: string) => `${n} file(s) saved to ${f}`, naming: 'Output name ({name}, {n}, {date})',
  original: 'The original files are not changed; results go to new files.',
  watches: 'Watched folders', watchAdd: 'Watch a folder…', watchTitle: 'Watch a folder',
  watchIntro: 'Every PDF that lands in the folder goes through the chosen workflow; the result is written to the output folder and the original moves to "processed" (or "failed"). Works while UstaPDF is open.',
  watchFolder: 'Folder to watch', watchOutput: 'Output folder (empty: ustapdf-out subfolder)', choose: 'Choose…', workflow: 'Workflow',
  pause: 'Pause', resume: 'Start', paused: 'paused', active: 'watching', stats: (p: number, f: number) => `${p} processed, ${f} failed`,
  watchDone: (f: string) => `Processed: ${f}`, watchFail: (f: string, e: string) => `Failed: ${f} — ${e}`, needWorkflow: 'Save a workflow first.',
  noWorkflow: (n: string) => `No workflow named "${n}"`,
};

export const workflowsTabTitle = () => `${L.tab}${recorder.on ? ' ●' : ''}`;

const stepTitle = (s: WorkflowStep) => toolTitle(s.tool, toolMap.get(s.tool)?.title ?? s.tool);
const fileName = (n: string) => `${n.replace(/[^\p{L}\p{N} ._-]+/gu, '_').trim() || 'workflow'}.ustapdf-workflow.json`;
const toBytes = (s: string) => new TextEncoder().encode(s);

function confirmBox(text: string, ok: string): Promise<boolean> {
  let yes = false;
  return modal(text, h('div'), [{ label: L.no }, { label: ok, primary: true, onClick: () => { yes = true; } }]).then(() => yes);
}

/** Save a workflow, asking before replacing one with the same name. */
async function saveWorkflow(w: Pick<Workflow, 'name' | 'description' | 'params' | 'steps'>): Promise<boolean> {
  const args = { name: w.name, description: w.description, params: w.params, steps: w.steps };
  let r = await run('save_workflow', args, { quiet: true });
  if (r.isError && /already exists/.test(r.text)) {
    if (!(await confirmBox(L.exists(w.name), L.overwrite))) return false;
    r = await run('save_workflow', { ...args, overwrite: true }, { quiet: true });
  }
  if (!r.isError) toast(lang === 'tr' ? `“${w.name}” iş akışı kaydedildi.` : `The workflow “${w.name}” was saved.`);
  return !r.isError;
}

async function finishRecording(refresh: () => void) {
  const steps = recorder.stop();
  if (!steps.length) { toast(L.nothing, true); refresh(); return; }
  const name = h('input', { placeholder: L.name, style: { width: '420px' } }) as HTMLInputElement;
  const desc = h('input', { placeholder: L.desc, style: { width: '420px' } }) as HTMLInputElement;
  const list = h('ol', { style: { margin: '6px 0', paddingLeft: '20px', fontSize: '12px' } }, ...steps.map((s) => h('li', {}, stepTitle(s))));
  let ok = false;
  await modal(L.saveTitle, h('div', { style: { display: 'grid', gap: '6px' } }, name, desc, list), [
    { label: L.cancel },
    { label: L.saveTitle, primary: true, onClick: async () => {
      if (!name.value.trim()) { name.focus(); return false; }
      ok = await saveWorkflow({ name: name.value, description: desc.value.trim() || undefined, steps });
      return ok;
    } },
  ]);
  refresh();
}

/** Typed value from a parameter field: numbers and booleans keep the type of the default. */
function paramValue(raw: string, def: unknown): unknown {
  if (raw === '') return undefined;
  if (typeof def === 'number' && raw.trim() !== '' && !Number.isNaN(Number(raw))) return Number(raw);
  if (typeof def === 'boolean') return /^(1|true|evet|yes)$/i.test(raw.trim());
  if (typeof def === 'object' && def !== null) { try { return JSON.parse(raw); } catch { return raw; } }
  return raw;
}

/** Run a workflow on files the user picks; results go to a chosen folder (desktop) or a download. */
async function batchDialog(w: Workflow, params: Record<string, unknown>) {
  let steps: WorkflowStep[];
  try { steps = substitute(w.steps, resolveParams(w, params)); } catch (e: any) { toast(e?.message ?? String(e), true); return; }
  const picked = await pickFiles('.pdf,application/pdf', true);
  if (!picked.length) return;
  const naming = h('input', { value: '{name}.pdf', style: { width: '100%' } }) as HTMLInputElement;
  const status = h('div', { class: 'desc' }, L.original);
  const list = h('div', { style: { maxHeight: '260px', overflow: 'auto', fontSize: '12px', marginTop: '6px' } });
  const body = h('div', { style: { display: 'grid', gap: '6px', width: '460px' } },
    h('div', {}, picked.length === 1 ? picked[0].name : `${picked.length} PDF`), h('label', {}, L.naming, naming), status, list);
  let results: BatchResult[] | undefined;
  let busyRun = false;
  const show = (rs: BatchResult[]) => list.replaceChildren(...rs.map((r) => h('div', { style: { color: r.ok ? '' : 'var(--danger, #c62828)' } }, `${r.ok ? '✓' : '✗'} ${r.source}${r.ok ? ` → ${r.name}` : `: ${r.error}`}`)));
  const process = async () => {
    if (busyRun) return false;
    if (results) return true;
    busyRun = true;
    try {
      const items = [];
      for (const f of picked) items.push({ name: f.name, bytes: await fileBytes(f) });
      results = await runBatch(ctx, items, {
        steps, label: `workflow "${w.name}"`, workflow: w.name, naming: naming.value,
        onProgress: (i, n, f) => { status.textContent = i < n ? L.batchProgress(i + 1, n, f) : ''; },
      });
      status.textContent = L.batchDone(results.filter((r) => r.ok).length, results.length);
      show(results);
    } finally { busyRun = false; }
    return false; // keep the dialog open to save the results
  };
  const save = async () => {
    if (!results) { await process(); return false; }
    const ok = results.filter((r) => r.ok);
    if (!ok.length) return true;
    if (desktop?.pickFolder && desktop.writeInFolder) {
      const folder = await desktop.pickFolder(L.pickOut);
      if (!folder) return false;
      for (const r of ok) r.output = await desktop.writeInFolder(folder, r.name!, r.bytes!);
      toast(L.savedTo(ok.length, folder));
      void desktop.showFolder?.(folder);
    } else if (ok.length === 1) {
      download(ok[0].name!, ok[0].bytes!);
    } else {
      download(`${w.name.replace(/[^\p{L}\p{N} ._-]+/gu, '_')}.zip`, zipFiles(Object.fromEntries(ok.map((r) => [r.name!, r.bytes!]))), 'application/zip');
    }
    return true;
  };
  await modal(L.batchTitle(w.name), body, [
    { label: L.cancel },
    { label: L.run, onClick: process },
    { label: desktop?.pickFolder ? L.saveTo : picked.length > 1 ? L.downloadZip : L.download, primary: true, onClick: save },
  ]);
}

/* ------------------------------------------------------------------ watched folders (desktop) */

const base = (p?: string) => (p ?? '').replace(/^.*[\\/]/, '');
let reloadPanel: (() => void) | undefined;

/** Desktop app: run the workflow for files the main process found in watched folders. Call once at start-up. */
export function initWatchedFolders() {
  if (!desktop?.onWatchJob || !desktop.watchJobDone || !desktop.watchReady) return;
  desktop.onWatchJob(async (job) => {
    let res: { ok: boolean; name?: string; data?: Uint8Array; error?: string };
    try {
      const w = await ctx.workflows!.get(job.workflow);
      if (!w) throw new Error(L.noWorkflow(job.workflow));
      const [r] = await runBatch(ctx, [{ name: job.name, bytes: job.data }], {
        steps: substitute(w.steps, resolveParams(w, job.params)), label: `workflow "${w.name}"`, workflow: w.name, naming: job.naming,
      });
      res = r.ok ? { ok: true, name: r.name, data: r.bytes } : { ok: false, error: r.error };
    } catch (e: any) {
      res = { ok: false, error: e?.message ?? String(e) };
    }
    await desktop!.watchJobDone!(job.jobId, res);
  });
  desktop.onWatchEvent?.((ev) => {
    if (ev.type === 'done') toast(L.watchDone(base(ev.file)));
    else toast(ev.type === 'failed' ? L.watchFail(base(ev.file), ev.error ?? '') : ev.error ?? 'error', true, 6000);
    reloadPanel?.();
  });
  void desktop.watchReady();
}

async function addWatchDialog(refresh: () => void) {
  const list = await ctx.workflows!.list();
  if (!list.length) { toast(L.needWorkflow, true); return; }
  const sel = h('select', {}, ...list.map((w) => h('option', { value: w.name }, w.name))) as HTMLSelectElement;
  let folder = '', output = '';
  const fIn = h('input', { readonly: true, style: { flex: '1' } }) as HTMLInputElement;
  const oIn = h('input', { readonly: true, style: { flex: '1' } }) as HTMLInputElement;
  const naming = h('input', { value: '{name}.pdf' }) as HTMLInputElement;
  const pick = (set: (p: string) => void, inp: HTMLInputElement, title: string) => h('button', { type: 'button', onclick: async () => { const p = await desktop!.pickFolder!(title); if (p) { set(p); inp.value = p; } } }, L.choose);
  const body = h('div', { style: { display: 'grid', gap: '8px', width: '480px' } },
    h('div', { class: 'desc' }, L.watchIntro),
    h('label', {}, L.workflow, sel),
    h('label', {}, L.watchFolder, h('div', { class: 'row', style: { gap: '6px' } }, fIn, pick((p) => { folder = p; }, fIn, L.watchFolder))),
    h('label', {}, L.watchOutput, h('div', { class: 'row', style: { gap: '6px' } }, oIn, pick((p) => { output = p; }, oIn, L.watchOutput))),
    h('label', {}, L.naming, naming));
  await modal(L.watchTitle, body, [
    { label: L.cancel },
    { label: L.watchTitle, primary: true, onClick: async () => {
      if (!folder) { toast(L.watchFolder, true); return false; }
      try {
        await desktop!.watchAdd!({ folder, output: output || undefined, workflow: sel.value, naming: naming.value && naming.value !== '{name}.pdf' ? naming.value : undefined });
      } catch (e: any) { toast(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true); return false; }
      refresh();
      return true;
    } },
  ]);
}

function watchSection(watches: WatchInfo[], refresh: () => void): HTMLElement {
  return h('div', { style: { marginTop: '14px' } },
    h('h4', { style: { margin: '0 0 6px' } }, L.watches),
    ...watches.map((w) => h('div', { class: 'tform', style: { border: '1px solid var(--line, #ddd)', borderRadius: '6px', padding: '8px', marginBottom: '6px' } },
      h('div', { style: { fontWeight: '600', wordBreak: 'break-all' } }, w.folder),
      h('div', { class: 'desc', style: { fontSize: '12px' } }, `→ ${w.output}`),
      h('div', { class: 'desc', style: { fontSize: '12px' } }, `${L.workflow}: ${w.workflow} · ${w.enabled && w.running ? L.active : L.paused} · ${L.stats(w.processed, w.failed)}`),
      w.last?.error ? h('div', { class: 'desc', style: { fontSize: '12px', color: 'var(--danger, #c62828)' } }, `${base(w.last.file)}: ${w.last.error}`) : null,
      h('div', { class: 'row', style: { gap: '6px' } },
        h('button', { onclick: async () => { await desktop!.watchEnable!(w.id, !w.enabled); refresh(); } }, w.enabled ? L.pause : L.resume),
        h('button', { onclick: () => desktop!.showFolder?.(w.output) }, L.openFolder),
        h('button', { onclick: async () => { if (await confirmBox(L.confirmDel(w.folder), L.yes)) { await desktop!.watchRemove!(w.id); refresh(); } } }, L.del)))),
    h('button', { onclick: () => addWatchDialog(refresh) }, L.watchAdd));
}

function card(w: Workflow, refresh: () => void): HTMLElement {
  const fields = (w.params ?? []).map((p) => {
    const inp = h('input', { placeholder: p.description ?? '', value: p.default === undefined ? '' : typeof p.default === 'string' ? p.default : JSON.stringify(p.default) }) as HTMLInputElement;
    return { p, inp, el: h('label', { title: p.description ?? '' }, `${p.name}${p.default === undefined && p.required !== false ? ' *' : ''}`, inp) };
  });
  const values = () => {
    const params: Record<string, unknown> = {};
    for (const f of fields) { const v = paramValue(f.inp.value, f.p.default); if (v !== undefined) params[f.p.name] = v; }
    return params;
  };
  const runBtn = h('button', { class: 'primary', onclick: async () => {
    if (!activeDoc()) { toast(L.noDoc, true); return; }
    const params = values();
    runBtn.disabled = true;
    try { await run('run_workflow', { name: w.name, ...(Object.keys(params).length ? { params } : {}) }); } finally { runBtn.disabled = false; }
  } }, L.run) as HTMLButtonElement;
  return h('details', { class: 'tool' },
    h('summary', {}, w.name, h('span', { style: { color: 'var(--muted)', fontSize: '11px', marginLeft: '6px' } }, `${w.steps.length} ${L.steps}`)),
    h('div', { class: 'tform' },
      w.description ? h('div', { class: 'desc' }, w.description) : null,
      h('ol', { style: { margin: '0 0 6px', paddingLeft: '20px', fontSize: '12px' } }, ...w.steps.map((s) => h('li', {}, stepTitle(s)))),
      ...fields.map((f) => f.el),
      h('div', { class: 'row', style: { gap: '6px' } },
        runBtn,
        h('button', { onclick: () => batchDialog(w, values()) }, L.batch),
        h('button', { onclick: () => download(fileName(w.name), toBytes(serializeWorkflows([w])), 'application/json') }, L.exp),
        h('button', { onclick: async () => {
          if (!(await confirmBox(L.confirmDel(w.name), L.yes))) return;
          await run('delete_workflow', { name: w.name }, { quiet: true });
          refresh();
        } }, L.del))));
}

async function importFiles(refresh: () => void) {
  const picked = await pickFiles('.json,application/json', true);
  let n = 0;
  for (const f of picked) {
    let list: Workflow[];
    try { list = parseWorkflowFile(new TextDecoder().decode(await fileBytes(f))); } catch (e: any) { toast(`${f.name}: ${e?.message ?? e}`, true); continue; }
    for (const w of list) if (await saveWorkflow(w)) n++;
  }
  if (n) toast(L.imported(n));
  refresh();
}

/** The Workflows tab. Re-renders itself after every change and while recording. */
export function workflowsPanel(): HTMLElement {
  const root = h('div', {});
  let off: (() => void) | undefined;
  const render = async () => {
    const list = await ctx.workflows!.list().catch((e) => { toast(String(e?.message ?? e), true); return [] as Workflow[]; });
    const watches = desktop?.watchList ? await desktop.watchList().catch(() => [] as WatchInfo[]) : undefined;
    const rec = recorder.on
      ? h('div', { class: 'desc', style: { background: 'var(--accent-soft, #fdecea)', padding: '8px', borderRadius: '6px' } },
          L.recording(recorder.steps.length),
          recorder.steps.length ? h('ol', { style: { margin: '6px 0 0', paddingLeft: '20px' } }, ...recorder.steps.map((s) => h('li', {}, stepTitle(s)))) : null,
          h('div', { class: 'row', style: { gap: '6px', marginTop: '6px' } },
            h('button', { class: 'primary', onclick: () => finishRecording(render) }, L.stopSave),
            h('button', { onclick: () => { recorder.stop(); void render(); } }, L.cancel)))
      : null;
    root.replaceChildren(
      h('div', { class: 'desc', style: { fontSize: '12px', color: 'var(--muted)', marginBottom: '8px' } }, L.intro),
      h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap', marginBottom: '8px' } },
        recorder.on ? null : h('button', { class: 'primary', onclick: () => recorder.start() }, L.record),
        h('button', { onclick: () => importFiles(render) }, L.imp),
        list.length ? h('button', { onclick: () => download(`ustapdf-workflows.json`, toBytes(serializeWorkflows(list)), 'application/json') }, L.expAll) : null),
      rec ?? '',
      list.length ? h('div', {}, ...list.map((w) => card(w, render))) : h('div', { class: 'desc' }, L.empty),
      watches ? watchSection(watches, render) : '',
      h('div', { class: 'desc', style: { fontSize: '11px', color: 'var(--muted)', marginTop: '10px' } }, (window as any).ustapdfDesktop?.readWorkflows ? L.whereDesktop : L.whereBrowser),
    );
  };
  off = recorder.onChange(() => { void render(); });
  void render();
  (root as any).dispose = () => off?.();
  /** re-read the list (workflows may have been saved by the AI or by Claude over MCP) */
  (root as any).reload = () => { void render(); };
  reloadPanel = () => { if (root.isConnected) void render(); };
  return root;
}
