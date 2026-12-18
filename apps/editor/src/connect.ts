/* "Connect to Claude" (#36): install the extension into Claude Desktop, or copy the setup for other clients. */
import { desktop } from './app';
import { lang } from './i18n';
import { h, modal, toast } from './ui';

const L = lang === 'tr' ? {
  title: "Claude'a bağla",
  intro: 'UstaPDF, Claude ve diğer yapay zekâ uygulamalarına PDF düzenleme araçları verir. Bağlandıktan sonra Claude’un yaptığı değişiklikler bu pencerede canlı görünür.',
  desktopH: 'Claude Desktop',
  desktopP: 'UstaPDF eklentisini kurar. Node.js gerekmez. Claude Desktop kurulum penceresini açar; çalışma klasörünü seçip "Yükle"ye basın.',
  install: 'Claude Desktop’a kur',
  noClaude: 'Claude Desktop bu bilgisayarda bulunamadı. Önce claude.ai/download adresinden kurun.',
  askDownload: 'Eklenti bu kurulumda yok. GitHub sürüm sayfasından indirilsin mi (yaklaşık 45 MB)?',
  download: 'İndir ve kur',
  opened: 'Claude Desktop’ta kurulum penceresi açıldı.',
  codeH: 'Claude Code',
  otherH: 'Cursor, VS Code, Windsurf ve diğerleri (Node.js 20+)',
  copy: 'Kopyala', copied: 'Kopyalandı',
  browser: 'Masaüstü uygulamasında bu düğme eklentiyi Claude Desktop’a doğrudan kurar. Tarayıcıda: sürüm sayfasından .mcpb dosyasını indirip çift tıklayın.',
} : {
  title: 'Connect to Claude',
  intro: 'UstaPDF gives Claude and other AI apps PDF editing tools. Once connected, Claude’s changes appear live in this window.',
  desktopH: 'Claude Desktop',
  desktopP: 'Installs the UstaPDF extension. No Node.js needed. Claude Desktop opens its install dialog: pick the working folder and press Install.',
  install: 'Install in Claude Desktop',
  noClaude: 'Claude Desktop was not found on this computer. Install it first from claude.ai/download.',
  askDownload: 'This installation does not include the extension. Download it from the GitHub releases page (about 45 MB)?',
  download: 'Download and install',
  opened: 'Claude Desktop opened its install dialog.',
  codeH: 'Claude Code',
  otherH: 'Cursor, VS Code, Windsurf and others (Node.js 20+)',
  copy: 'Copy', copied: 'Copied',
  browser: 'In the desktop app this button installs the extension into Claude Desktop directly. In the browser: download the .mcpb file from the releases page and double-click it.',
};

const CODE = 'claude mcp add --scope user ustapdf -- npx -y @ustapdf/mcp';
const JSON_CFG = '{ "mcpServers": { "ustapdf": { "command": "npx", "args": ["-y", "@ustapdf/mcp"] } } }';

function copyRow(text: string) {
  const b = h('button', { onclick: async () => { await navigator.clipboard.writeText(text); b.textContent = L.copied; } }, L.copy);
  return h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, h('code', { style: { flex: '1', fontSize: '12px', padding: '6px', background: 'var(--bg2, #f3f3f3)', borderRadius: '4px', overflowX: 'auto', whiteSpace: 'nowrap' } }, text), b);
}

export async function connectDialog() {
  const status = await desktop?.claudeStatus?.().catch(() => undefined);
  const msg = h('p', { class: 'muted', style: { minHeight: '1em' } });
  const install = async (allowDownload: boolean) => {
    try {
      const r = await desktop!.claudeInstall!(allowDownload);
      if (r.needsDownload) {
        msg.replaceChildren(L.askDownload, ' ', h('button', { class: 'primary', onclick: () => install(true) }, L.download));
        return;
      }
      msg.textContent = L.opened;
      toast(`✓ ${L.opened}`);
    } catch (e: any) { msg.textContent = e?.message ?? String(e); }
  };
  const desktopPart = desktop?.claudeInstall
    ? [h('p', {}, L.desktopP), status && !status.claudeDesktop ? h('p', { class: 'muted' }, L.noClaude) : '', h('button', { class: 'primary', onclick: () => install(false) }, L.install), msg]
    : [h('p', { class: 'muted' }, L.browser)];
  const body = h('div', { style: { width: '520px', maxWidth: '90vw' } },
    h('p', {}, L.intro),
    h('h4', {}, L.desktopH), ...desktopPart,
    h('h4', {}, L.codeH), copyRow(CODE),
    h('h4', {}, L.otherH), copyRow(JSON_CFG));
  await modal(L.title, body, [{ label: lang === 'tr' ? 'Kapat' : 'Close' }]);
}
