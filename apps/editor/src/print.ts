/*
 * Print the open document: every page is drawn as it looks (comments and filled fields included) and
 * handed to the system's print window, one printed page per PDF page, in the page's own size.
 */
import { restrictionsOf } from '@ustapdf/core';
import { activeDoc, getPdf } from './app';
import { pdfjs } from './host';
import { t } from './i18n';
import { printPlan } from './print-plan';
import { h, toast } from './ui';

export const canPrint = typeof window.print === 'function' && !/; wv\)/.test(navigator.userAgent);
let busy = false;

function clear() {
  const root = document.getElementById('printroot');
  root?.querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
  root?.remove();
  document.getElementById('printstyle')?.remove();
}
window.addEventListener('afterprint', clear);

export async function printDocument(): Promise<void> {
  const d = activeDoc();
  if (!d) return toast(t.printNoDoc, true);
  if (!canPrint) return toast(t.printUnsupported, true, 7000);
  // the author of a restricted document may have forbidden printing: that is kept, as every other limit is
  if (restrictionsOf(d.bytes)?.printing === false) return toast(`🔒 ${t.printForbidden}`, true, 8000);
  if (busy) return;
  busy = true;
  const { id, version } = d;
  try {
    clear();
    const pdf = await getPdf(d);
    const proxies: any[] = [];
    for (let p = 1; p <= pdf.numPages; p++) proxies.push(await pdf.getPage(p));
    const plan = printPlan(proxies.map((x) => { const v = x.getViewport({ scale: 1 }); return { width: v.width, height: v.height }; }));
    const root = h('div', { id: 'printroot' });
    for (let i = 0; i < proxies.length; i++) {
      toast(t.printPreparing.replace('{page}', String(i + 1)).replace('{total}', String(proxies.length)), false, 60000);
      const vp = proxies[i].getViewport({ scale: plan.pages[i].scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
      const g = canvas.getContext('2d')!;
      g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
      // intent print: comments and form fields are drawn as the document has them, not left to the screen's inputs
      await proxies[i].render({ canvas, canvasContext: g, viewport: vp, intent: 'print', annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, plan.jpeg ? 'image/jpeg' : 'image/png', 0.92));
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error(t.printFailed);
      const img = h('img', { src: URL.createObjectURL(blob), alt: '' }) as HTMLImageElement;
      root.append(h('div', { class: plan.pages[i].cls }, img));
      await img.decode().catch(() => {});
      const now = activeDoc();
      if (!now || now.id !== id || now.version !== version) { root.querySelectorAll('img').forEach((x) => URL.revokeObjectURL(x.src)); return toast(t.printChanged, true); }
    }
    document.head.append(h('style', { id: 'printstyle' }, plan.css));
    document.body.append(root);
    document.querySelector('.toast')?.remove();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    window.print();
  } catch (e: any) {
    clear();
    toast(`${t.printFailed} ${e?.message ?? ''}`.trim(), true, 8000);
  } finally {
    busy = false;
  }
}
