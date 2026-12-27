import { lang } from './i18n';
import { h, logoSvg, modal } from './ui';
import { desktop } from './app';
import { checkForUpdates } from './update';
import { defaultAppLine } from './default-app';

import { APP_VERSION } from './version-info';
import { reportProblem } from './report';
export { APP_VERSION };
declare const __APP_BUILD__: string;
const APP_BUILD = typeof __APP_BUILD__ === 'string' ? __APP_BUILD__ : '';

const REPO = 'https://github.com/ustapdf/ustapdf';
const tr = lang === 'tr';

const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
const section = (title: string, ...body: (HTMLElement | string)[]) =>
  h('div', { class: 'helpsec' }, h('h4', {}, title), ...body);
const list = (items: (string | HTMLElement)[]) => h('ul', {}, ...items.map((i) => h('li', {}, i)));

const SHORTCUTS: [string, string, string][] = [
  ['Ctrl+O', 'Dosya aç', 'Open file'],
  ['Ctrl+S', 'Kaydet', 'Save'],
  ['Ctrl+Shift+S', 'Farklı kaydet', 'Save as'],
  ['Ctrl+P', 'Yazdır', 'Print'],
  ['Ctrl+Z / Ctrl+Y', 'Geri al / Yinele', 'Undo / Redo'],
  ['Ctrl+F / F3', 'Belgede ara / sonraki sonuç', 'Search the document / next match'],
  ['Ctrl+H', 'Bul ve değiştir', 'Find and replace'],
  ['Ctrl+W', 'Belgeyi kapat', 'Close the document'],
  ['Ctrl+Tab', 'Sonraki belge', 'Next document'],
  ['Ctrl+,', 'Tercihler', 'Preferences'],
  ['Ctrl + / Ctrl −', 'Yakınlaştır / Uzaklaştır', 'Zoom in / out'],
  ['Ctrl+0 / Ctrl+1 / Ctrl+2', 'Sayfaya sığdır / Gerçek boyut / Genişliğe sığdır', 'Fit page / Actual size / Fit width'],
  ['Alt+← / Alt+→', 'Önceki / sonraki görünüm', 'Previous / next view'],
  ['Home / End', 'İlk / son sayfa', 'First / last page'],
  ['← → / PgUp PgDn', 'Önceki / sonraki sayfa', 'Previous / next page'],
  ['Delete', 'Seçili sayfaları sil', 'Delete selected pages'],
  ['Esc', 'Seç aracına dön', 'Back to the Select tool'],
  ['H', 'El aracı (sayfayı sürükleyerek kaydır)', 'Hand tool (drag to scroll)'],
  ['V T E', 'Seç / Metin ekle / Metni düzenle', 'Select / Add text / Edit text'],
  ['U N', 'Vurgula / Not', 'Highlight / Note'],
  ['P R O A L', 'Kalem / Dikdörtgen / Elips / Ok / Çizgi', 'Pen / Rectangle / Ellipse / Arrow / Line'],
  ['I S K X', 'Resim / İmza / Bağlantı / Silgi', 'Image / Signature / Link / Eraser'],
  [tr ? 'Sağ tık' : 'Right-click', 'Sayfa, seçim ve küçük resim menüleri', 'Menus for the page, the selection and thumbnails'],
  ['Space', 'Boşluk tuşunu basılı tut: geçici el aracı', 'Hold Space: temporary hand tool'],
  ['F1', 'Bu yardım', 'This help'],
];

export function showHelp() {
  const body = h('div', { class: 'helpbody' },
    section(tr ? 'Başlarken' : 'Getting started', list(tr ? [
      'PDF açmak için Aç düğmesini kullanın ya da dosyayı pencereye sürükleyin.',
      'Üstteki sekmeler (Görünüm, Düzenle, Yorum, Sayfalar, Form, Koruma, Dönüştür, 3B) araçları gruplar. Bir sekmeye çift tıklarsanız araç satırı gizlenir.',
      '“…” ile biten komutlar ayar penceresi açar. Bütün komutların listesi için “Tüm araçlar”a tıklayın.',
      'Değişiklikler siz Kaydet diyene kadar diske yazılmaz. Geri al ile her adımı geri alabilirsiniz.',
    ] : [
      'Open a PDF with the Open button or drag the file onto the window.',
      'The tabs at the top (View, Edit, Comment, Pages, Form, Protect, Convert, 3D) group the tools. Double-click a tab to hide the tool row.',
      'Commands ending in “…” open a settings dialog. “All tools” lists every command.',
      'Nothing is written to disk until you Save, and every step can be undone.',
    ])),
    section(tr ? 'Yapay zekâ ile kullanım' : 'Using it with AI', list(tr ? [
      'Sağ paneldeki AI Asistan sekmesinden belge hakkında soru sorabilir ya da işlem isteyebilirsiniz.',
      'Claude Desktop veya Claude Code’a UstaPDF MCP sunucusu eklendiğinde üstte “Claude bağlı” görünür. Claude’un yaptığı değişiklikleri burada canlı görürsünüz.',
      h('span', {}, 'Kurulum adımları: ', link(`${REPO}#readme`, 'README')),
    ] : [
      'Ask questions or request edits in the AI Assistant tab of the right panel.',
      'When the UstaPDF MCP server is added to Claude Desktop or Claude Code, “Claude connected” shows at the top and you see Claude’s edits live.',
      h('span', {}, 'Setup steps: ', link(`${REPO}#readme`, 'README')),
    ])),
    section(tr ? 'Klavye kısayolları' : 'Keyboard shortcuts',
      h('table', { class: 'keys' }, ...SHORTCUTS.map(([k, a, b]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, tr ? a : b))))),
    section(tr ? 'Sorun mu var?' : 'Something wrong?',
      h('p', {}, tr ? 'Hata bildirmek ya da öneride bulunmak için: ' : 'To report a bug or suggest something: ',
        h('button', { type: 'button', onclick: () => reportProblem() }, tr ? 'Sorun bildir…' : 'Report a problem…'), ' ', link(`${REPO}/issues`, tr ? 'Bildirilen sorunlar (GitHub)' : 'Reported problems (GitHub)'))),
  );
  void modal(tr ? 'Yardım' : 'Help', body, [
    { label: tr ? 'Hakkında' : 'About', onClick: () => { setTimeout(showAbout, 0); } },
    { label: tr ? 'Kapat' : 'Close', primary: true },
  ]);
}

export function showAbout() {
  const body = h('div', { class: 'helpbody about' },
    h('div', { class: 'aboutlogo', html: logoSvg(56) }),
    h('div', { class: 'aboutname' }, 'UstaPDF'),
    h('div', { class: 'muted' }, `${tr ? 'Sürüm' : 'Version'} ${APP_VERSION}`),
    APP_BUILD ? h('div', { class: 'muted aboutbuild' }, `${tr ? 'Yapım' : 'Build'} ${APP_BUILD}`) : '',
    h('p', {}, tr
      ? 'Yapay zekâ uyumlu, ücretsiz ve açık kaynak PDF düzenleyici.'
      : 'A free, open-source, AI-ready PDF editor.'),
    h('p', {}, tr ? 'MIT lisansı ile dağıtılır. Üçüncü taraf bileşenler (pdf.js, veraPDF ve diğerleri) kendi lisanslarıyla gelir.'
      : 'Released under the MIT license. Third-party components (pdf.js, veraPDF and others) keep their own licenses.'),
    h('p', {}, link(REPO, 'github.com/ustapdf/ustapdf'), ' · ', link(`${REPO}/blob/main/LICENSE`, tr ? 'Lisans' : 'License'),
      ' · ', link(`${REPO}/releases`, tr ? 'Sürümler' : 'Releases')),
    h('p', {}, h('button', { type: 'button', onclick: () => reportProblem() }, tr ? 'Sorun bildir…' : 'Report a problem…')),
    desktop?.updateCheck ? h('p', {},
      h('button', { onclick: () => void checkForUpdates(true) }, tr ? 'Güncellemeleri denetle' : 'Check for updates'), ' ',
      h('label', { class: 'muted' }, h('input', { type: 'checkbox', checked: localStorage.getItem('ustapdf.updates') === 'on', onchange: (e: Event) => localStorage.setItem('ustapdf.updates', (e.target as HTMLInputElement).checked ? 'on' : 'off') }), tr ? ' Yeni sürümü haber ver' : ' Tell me about new versions')) : '',
  );
  const def = defaultAppLine();
  if (def) body.append(def);
  void modal(tr ? 'Hakkında' : 'About', body, [{ label: tr ? 'Kapat' : 'Close', primary: true }]);
}
