import { lang } from './i18n';
import { h, modal } from './ui';
import { desktop } from './app';
import { checkForUpdates } from './update';
import { defaultAppLine } from './default-app';

declare const __APP_VERSION__: string;
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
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
  ['Ctrl+F', 'Belgede ara', 'Search the document'],
  ['Ctrl + / Ctrl −', 'Yakınlaştır / Uzaklaştır', 'Zoom in / out'],
  ['Ctrl+0 / Ctrl+1 / Ctrl+2', 'Sayfaya sığdır / Gerçek boyut / Genişliğe sığdır', 'Fit page / Actual size / Fit width'],
  ['Alt+← / Alt+→', 'Önceki / sonraki görünüm', 'Previous / next view'],
  ['Home / End', 'İlk / son sayfa', 'First / last page'],
  ['← → / PgUp PgDn', 'Önceki / sonraki sayfa', 'Previous / next page'],
  ['Delete', 'Seçili sayfaları sil', 'Delete selected pages'],
  ['Esc', 'Seç aracına dön', 'Back to the Select tool'],
  ['H', 'El aracı (sayfayı sürükleyerek kaydır)', 'Hand tool (drag to scroll)'],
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
        link(`${REPO}/issues`, tr ? 'GitHub Issues' : 'GitHub Issues'))),
  );
  void modal(tr ? 'Yardım' : 'Help', body, [
    { label: tr ? 'Hakkında' : 'About', onClick: () => { setTimeout(showAbout, 0); } },
    { label: tr ? 'Kapat' : 'Close', primary: true },
  ]);
}

export function showAbout() {
  const body = h('div', { class: 'helpbody about' },
    h('div', { class: 'aboutlogo', html: '<svg viewBox="0 0 32 32" width="56" height="56"><rect width="32" height="32" rx="7" fill="#1e63d6"/><path d="M9 7h9l6 6v12H9z" fill="white"/><path d="M18 7v6h6" fill="#b9cdf5"/></svg>' }),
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
    desktop?.updateCheck ? h('p', {},
      h('button', { onclick: () => void checkForUpdates(true) }, tr ? 'Güncellemeleri denetle' : 'Check for updates'), ' ',
      h('label', { class: 'muted' }, h('input', { type: 'checkbox', checked: localStorage.getItem('ustapdf.updates') === 'on', onchange: (e: Event) => localStorage.setItem('ustapdf.updates', (e.target as HTMLInputElement).checked ? 'on' : 'off') }), tr ? ' Yeni sürümü haber ver' : ' Tell me about new versions')) : '',
  );
  const def = defaultAppLine();
  if (def) body.append(def);
  void modal(tr ? 'Hakkında' : 'About', body, [{ label: tr ? 'Kapat' : 'Close', primary: true }]);
}
