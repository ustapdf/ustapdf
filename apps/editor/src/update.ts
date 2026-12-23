/*
 * Updates (#7): asked once, then looked for at most once a day. When the user agrees to an update, the
 * app downloads the file for this installation, checks it against the published checksum and installs
 * it (electron/update.cjs says what that means on each system). Nothing is installed without a click.
 */
import { desktop } from './app';
import { ws } from './host';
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
  update: 'İndir ve kur', downloading: (name: string) => `İndiriliyor: ${name}`, cancel: 'Vazgeç',
  checked: 'İndirildi ve yayınlanan sağlama toplamıyla karşılaştırıldı.',
  restart: 'Kurulum için UstaPDF kapanacak ve yeni sürüm açılacak.', installNow: 'Kur ve yeniden başlat',
  unsaved: (n: number) => `Kaydedilmemiş ${n} belge var. Önce kaydedin, sonra kurun; kapanırken kaydedilmemiş değişiklikler kaybolur.`,
  opened: (f: string) => `Kurulum dosyası açıldı: ${f}. Kurulumu sistem tamamlar ve gerekirse parolanızı sorar. Bittiğinde UstaPDF'i yeniden başlatın.`,
  kinds: { 'win-setup': 'Kurulum kendiliğinden yapılır ve yeni sürüm açılır.', 'win-portable': 'Yeni sürüm, kullandığınız dosyanın yanına ayrı bir dosya olarak indirilir ve açılır; eski dosya yerinde kalır, silebilirsiniz.', appimage: 'AppImage dosyası yenisiyle değiştirilir ve yeniden açılır.', deb: 'Paket indirilir ve sistemin kurucusunda açılır.', mac: 'Disk görüntüsü indirilir ve açılır; UstaPDF\'i Uygulamalar klasörüne sürüklersiniz.' } as Record<string, string>,
} : {
  askTitle: 'Updates', ask: 'Should UstaPDF tell you when a new version is out? It then asks GitHub for the list of releases at most once a day; nothing about you is sent.',
  yes: 'Yes, tell me', no: 'No',
  title: (v: string) => `UstaPDF ${v} is out`, current: (v: string) => `Installed: ${v}`,
  download: 'Open the release page', later: 'Later', skip: 'Skip this version',
  none: (v: string) => `UstaPDF is up to date (${v}).`,
  update: 'Download and install', downloading: (name: string) => `Downloading ${name}`, cancel: 'Cancel',
  checked: 'Downloaded and compared with the published checksum.',
  restart: 'UstaPDF will close to install and the new version will open.', installNow: 'Install and restart',
  unsaved: (n: number) => `${n} document(s) are not saved. Save them first, then install; unsaved changes are lost when the app closes.`,
  opened: (f: string) => `The installer was opened: ${f}. The system finishes the installation and asks for your password if it needs it. Start UstaPDF again afterwards.`,
  kinds: { 'win-setup': 'It is installed by itself and the new version opens.', 'win-portable': 'The new version is downloaded next to the file you use, as a file of its own, and opened; the old file stays and can be deleted.', appimage: 'The AppImage file is replaced by the new one and opened again.', deb: 'The package is downloaded and opened in the system\'s installer.', mac: 'The disk image is downloaded and opened; you drag UstaPDF to Applications.' } as Record<string, string>,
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
      h('p', { class: 'muted' }, L.current(r.current), latest.install ? ` ${L.kinds[latest.install.kind] ?? ''}` : ''),
      h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: '320px', overflow: 'auto', fontSize: '12px' } }, notes)), [
      { label: L.skip, onClick: () => { localStorage.setItem(SKIP, latest.version); } },
      { label: L.later },
      // a release without a file for this installation (or one whose checksum is not published) is only pointed to
      latest.install && desktop!.updateDownload
        ? { label: L.update, primary: true, onClick: () => { void installUpdate(latest.install!); } }
        : { label: L.download, primary: true, onClick: () => { window.open(latest.url, '_blank'); } },
    ]);
  } catch (e: any) {
    if (manual) await modal(L.askTitle, h('p', {}, e?.message ?? String(e)), [{ label: 'OK' }]);
  }
}

type Install = { kind: string; name: string; size: number; restarts: boolean };
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/** Download, check, and install after one more click (the app closes: unsaved documents must be saved first). */
async function installUpdate(u: Install) {
  const d = desktop!;
  const bar = h('progress', { max: 1, value: 0, style: { width: '100%' } }) as HTMLProgressElement;
  const note = h('p', { class: 'muted' }, `0 / ${mb(u.size)}`);
  d.onUpdateProgress?.((p) => { bar.value = p.total ? p.received / p.total : 0; note.textContent = `${mb(p.received)} / ${mb(p.total || u.size)}`; });
  let cancelled = false, failed: string | undefined, done = false;
  const box = modal(L.downloading(u.name), h('div', { style: { width: '420px', maxWidth: '90vw' } }, bar, note), [{ label: L.cancel, onClick: () => { cancelled = true; void d.updateCancel?.(); } }]);
  try { await d.updateDownload!(); done = true; } catch (e: any) { failed = e?.message ?? String(e); }
  // the download window closes by itself when the download ends
  (bar.closest('.modal-bg') as HTMLElement | null)?.click();
  await box;
  if (cancelled) return;
  if (!done) { await modal(L.askTitle, h('p', { style: { maxWidth: '460px' } }, failed ?? ''), [{ label: 'OK', primary: true }]); return; }
  const unsaved = () => ws.list().filter((x) => x.dirty).length;
  const warn = h('p', { style: { maxWidth: '460px' } });
  const tell = () => { warn.textContent = u.restarts && unsaved() ? L.unsaved(unsaved()) : u.restarts ? L.restart : ''; };
  tell();
  let result: { restart: boolean; file?: string } | undefined;
  await modal(L.title(u.name), h('div', {}, h('p', {}, L.checked), warn), [
    { label: L.later },
    { label: u.restarts ? L.installNow : L.update, primary: true, onClick: async () => {
      if (u.restarts && unsaved()) { tell(); return false; } // stays open until the documents are saved
      try { result = await d.updateInstall!(); } catch (e: any) { warn.textContent = e?.message ?? String(e); return false; }
    } },
  ]);
  if (result && !result.restart && result.file) await modal(L.askTitle, h('p', { style: { maxWidth: '460px' } }, L.opened(result.file)), [{ label: 'OK', primary: true }]);
}
