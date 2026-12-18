/* Update check (#7): asked once, then at most once a day; the user downloads the new version. */
import { desktop } from './app';
import { lang } from './i18n';
import { h, modal } from './ui';

const KEY = 'ustapdf.updates'; // 'on' | 'off'
const LAST = 'ustapdf.updates.last';
const SKIP = 'ustapdf.updates.skip';

const L = lang === 'tr' ? {
  askTitle: 'Güncellemeler', ask: 'UstaPDF yeni sürüm çıktığında size haber versin mi? Bunun için günde en fazla bir kez GitHub’dan sürüm listesi istenir; sizinle ilgili hiçbir bilgi gönderilmez.',
  yes: 'Evet, haber ver', no: 'Hayır',
  title: (v: string) => `UstaPDF ${v} çıktı`, current: (v: string) => `Kurulu sürüm: ${v}`,
  download: 'Sürüm sayfasını aç', later: 'Sonra', skip: 'Bu sürümü atla',
  none: (v: string) => `UstaPDF güncel (${v}).`,
} : {
  askTitle: 'Updates', ask: 'Should UstaPDF tell you when a new version is out? It then asks GitHub for the list of releases at most once a day; nothing about you is sent.',
  yes: 'Yes, tell me', no: 'No',
  title: (v: string) => `UstaPDF ${v} is out`, current: (v: string) => `Installed: ${v}`,
  download: 'Open the release page', later: 'Later', skip: 'Skip this version',
  none: (v: string) => `UstaPDF is up to date (${v}).`,
};

/** Called at start-up (desktop only). */
export function initUpdates() {
  if (!desktop?.updateCheck) return;
  setTimeout(async () => {
    let pref = localStorage.getItem(KEY);
    if (!pref) {
      await modal(L.askTitle, h('p', { style: { maxWidth: '440px' } }, L.ask), [
        { label: L.no, onClick: () => { pref = 'off'; } },
        { label: L.yes, primary: true, onClick: () => { pref = 'on'; } },
      ]);
      localStorage.setItem(KEY, pref ?? 'off');
    }
    if (pref !== 'on') return;
    if (Date.now() - Number(localStorage.getItem(LAST) ?? 0) < 24 * 3600e3) return;
    await checkForUpdates(false);
  }, 8000);
}

/** Check now; `manual` also reports "up to date" and errors. */
export async function checkForUpdates(manual: boolean) {
  try {
    const r = await desktop!.updateCheck!();
    localStorage.setItem(LAST, String(Date.now()));
    if (!r.latest || (!manual && localStorage.getItem(SKIP) === r.latest.version)) {
      if (manual) await modal(L.askTitle, h('p', {}, L.none(r.current)), [{ label: 'OK', primary: true }]);
      return;
    }
    const latest = r.latest;
    const notes = latest.notes.length > 1500 ? `${latest.notes.slice(0, 1500)}…` : latest.notes;
    await modal(L.title(latest.version), h('div', { style: { width: '520px', maxWidth: '90vw' } },
      h('p', { class: 'muted' }, L.current(r.current)),
      h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: '320px', overflow: 'auto', fontSize: '12px' } }, notes)), [
      { label: L.skip, onClick: () => { localStorage.setItem(SKIP, latest.version); } },
      { label: L.later },
      { label: L.download, primary: true, onClick: () => { window.open(latest.url, '_blank'); } },
    ]);
  } catch (e: any) {
    if (manual) await modal(L.askTitle, h('p', {}, e?.message ?? String(e)), [{ label: 'OK' }]);
  }
}
