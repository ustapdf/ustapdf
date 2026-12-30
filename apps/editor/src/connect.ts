/* "Connect an AI app" (#36): install the extension into Claude Desktop, or copy the setup for other MCP clients
 * (Claude Code, Codex, Cursor, VS Code, Gemini CLI…). When the connected app runs an older UstaPDF server,
 * this is also where the user learns how to update it. */
import { clientDisplayName, isClaudeDesktop } from '@ustapdf/core';
import { desktop } from './app';
import { bridgeState } from './bridge';
import { lang } from './i18n';
import { h, modal, toast } from './ui';

const L = lang === 'tr' ? {
  title: 'Yapay zekâya bağla',
  intro: 'UstaPDF; Claude, Codex, Cursor gibi MCP destekleyen yapay zekâ uygulamalarına PDF düzenleme araçları verir. Bağlandıktan sonra yaptıkları değişiklikler bu pencerede canlı görünür.',
  oldH: 'Güncelleme gerekiyor',
  oldP: (c: string) => `${c} eski bir UstaPDF sunucusu kullanıyor.`,
  oldDesktop: 'Claude Desktop kullanıyorsanız aşağıdaki "Claude eklentisini güncelle" düğmesi yeni eklentiyi kurar; ardından gerekirse Claude Desktop’ı yeniden başlatın.',
  oldReady: 'Claude Desktop’taki UstaPDF eklentisi 0.6.11 ya da daha yeniyse yapmanız gereken tek şey Claude Desktop’ı yeniden başlatmak: yeni sunucu hazır. Eklenti daha eskiyse aşağıdaki düğmeyle bir kez güncelleyin; sonrakiler kendiliğinden olur.',
  // no suffix on the app's name: Turkish suffixes depend on how the name is pronounced
  oldNpx: (c?: string) => `${c ? `${c} uygulamasını` : 'Yapay zekâ uygulamanızı'} yeniden başlatın. Ayarınızda komut npx ise "@ustapdf/mcp@latest" yazdığından emin olun: o zaman her yeniden başlatmada en yeni sürüm iner.`,
  update: 'Claude eklentisini güncelle',
  desktopH: 'Claude Desktop',
  desktopP: 'UstaPDF eklentisini kurar. Node.js gerekmez. Claude Desktop kurulum penceresini açar; çalışma klasörünü seçip "Yükle"ye basın.',
  install: 'Claude Desktop’a kur',
  inConfig: 'UstaPDF, Claude Desktop’a zaten ekli (ayar dosyasında). Yeniden kurmanız gerekmez.',
  inExtension: 'UstaPDF eklentisi Claude Desktop’ta zaten kurulu.',
  restart: 'Yeni sürüme geçmek için Claude’u yeniden başlatın: saatin yanındaki Claude simgesinden tamamen çıkın, sonra yeniden açın. Pencereyi kapatmak yetmeyebilir.',
  notLatest: 'Ayar dosyasındaki komut "@ustapdf/mcp@latest" değil. Kendiliğinden güncellenmesi için dosyadaki sürümü böyle değiştirin, sonra Claude’u yeniden başlatın.',
  noClaude: 'Claude Desktop bu bilgisayarda bulunamadı. Önce claude.ai/download adresinden kurun.',
  askDownload: 'Eklenti bu kurulumda yok. GitHub sürüm sayfasından indirilsin mi (yaklaşık 45 MB)?',
  download: 'İndir ve kur',
  opened: 'Eklenti Claude Desktop’a verildi. Açılan pencerede "Yükle"ye basın.',
  openedNot: 'Pencere çıkmazsa Claude Desktop’ta Ayarlar → Uzantılar bölümünden şu dosyayı seçin:',
  manual: 'Claude Desktop kendiliğinden açılamadı. Eklentinin klasörü açıldı: Claude Desktop’ta Ayarlar → Uzantılar bölümünden şu dosyayı seçin:',
  codeH: 'Claude Code',
  codexH: 'OpenAI Codex',
  codexP: '~/.codex/config.toml dosyasına ekleyin:',
  otherH: ' ve diğerleri (Node.js 20+)',
  otherP: 'Uygulamanın MCP ayar dosyasına (Cursor: ~/.cursor/mcp.json, Gemini CLI: ~/.gemini/settings.json):',
  vscodeH: 'VS Code',
  vscodeP: 'Proje klasöründeki .vscode/mcp.json dosyasına:',
  copy: 'Kopyala', copied: 'Kopyalandı',
  browser: 'Masaüstü uygulamasında bu düğme eklentiyi Claude Desktop’a doğrudan kurar. Tarayıcıda: sürüm sayfasından .mcpb dosyasını indirip çift tıklayın.',
} : {
  title: 'Connect an AI app',
  intro: 'UstaPDF gives PDF editing tools to AI apps that support MCP, such as Claude, Codex or Cursor. Once connected, their changes appear live in this window.',
  oldH: 'Update needed',
  oldP: (c: string) => `${c} is using an older UstaPDF server.`,
  oldReady: 'If the UstaPDF extension in Claude Desktop is 0.6.11 or newer, just restart Claude Desktop: the new server is ready. If it is older, update it once with the button below; later updates come by themselves.',
  oldDesktop: 'With Claude Desktop, the "Update the Claude extension" button below installs the new extension; restart Claude Desktop afterwards if needed.',
  oldNpx: (c?: string) => `Restart ${c ?? 'your AI app'}. If its setup runs npx, make sure the command says "@ustapdf/mcp@latest": then every restart gets the newest version.`,
  update: 'Update the Claude extension',
  desktopH: 'Claude Desktop',
  desktopP: 'Installs the UstaPDF extension. No Node.js needed. Claude Desktop opens its install dialog: pick the working folder and press Install.',
  install: 'Install in Claude Desktop',
  inConfig: 'UstaPDF is already set up in Claude Desktop (in its settings file). There is no need to install it again.',
  inExtension: 'The UstaPDF extension is already installed in Claude Desktop.',
  restart: 'To move to the new version, restart Claude: quit it completely from its icon next to the clock, then open it again. Closing the window may not be enough.',
  notLatest: 'The command in the settings file is not "@ustapdf/mcp@latest". Change it to that so it updates by itself, then restart Claude.',
  noClaude: 'Claude Desktop was not found on this computer. Install it first from claude.ai/download.',
  askDownload: 'This installation does not include the extension. Download it from the GitHub releases page (about 45 MB)?',
  download: 'Download and install',
  opened: 'The extension was handed to Claude Desktop. Press Install in the window it opens.',
  openedNot: 'If no window appears, choose this file in Claude Desktop under Settings → Extensions:',
  manual: 'Claude Desktop could not be opened. The folder of the extension is open: choose this file in Claude Desktop under Settings → Extensions:',
  codeH: 'Claude Code',
  codexH: 'OpenAI Codex',
  codexP: 'Add to ~/.codex/config.toml:',
  otherH: ' and others (Node.js 20+)',
  otherP: 'In the app’s MCP settings file (Cursor: ~/.cursor/mcp.json, Gemini CLI: ~/.gemini/settings.json):',
  vscodeH: 'VS Code',
  vscodeP: 'In .vscode/mcp.json in the project folder:',
  copy: 'Copy', copied: 'Copied',
  browser: 'In the desktop app this button installs the extension into Claude Desktop directly. In the browser: download the .mcpb file from the releases page and double-click it.',
};

// @latest: npx then fetches the newest UstaPDF server whenever the AI app starts it
const PKG = '@ustapdf/mcp@latest';
const CODE = `claude mcp add --scope user ustapdf -- npx -y ${PKG}`;
const CODEX = `[mcp_servers.ustapdf]\ncommand = "npx"\nargs = ["-y", "${PKG}"]`;
const JSON_CFG = `{ "mcpServers": { "ustapdf": { "command": "npx", "args": ["-y", "${PKG}"] } } }`;
const VSCODE = `{ "servers": { "ustapdf": { "command": "npx", "args": ["-y", "${PKG}"] } } }`;

/** Names of programs keep their own capitals: a heading in Turkish would make GEMİNİ of Gemini. */
const NAME = { lang: 'en' };

function copyRow(text: string) {
  const b = h('button', { onclick: async () => { await navigator.clipboard.writeText(text); b.textContent = L.copied; } }, L.copy);
  return h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, h('code', { style: { flex: '1', fontSize: '12px', padding: '6px', background: 'var(--bg2, #f3f3f3)', borderRadius: '4px', overflowX: 'auto', whiteSpace: 'pre' } }, text), b);
}

export async function connectDialog() {
  const status = await desktop?.claudeStatus?.().catch(() => undefined);
  const msg = h('div', { class: 'muted', style: { minHeight: '1em' } });
  const install = async (allowDownload: boolean) => {
    try {
      const r = await desktop!.claudeInstall!(allowDownload);
      if (r.needsDownload) {
        msg.replaceChildren(L.askDownload, ' ', h('button', { class: 'primary', onclick: () => install(true) }, L.download));
        return;
      }
      const byHand = r.how === 'manual';
      msg.replaceChildren(...(byHand ? [L.manual] : [L.opened, h('br'), L.openedNot]), r.file ? copyRow(r.file) : '');
      if (!byHand) toast(`✓ ${L.opened}`);
    } catch (e: any) { msg.textContent = e?.message ?? String(e); }
  };
  // the connected AI app runs an older UstaPDF server: say how to update it
  // (one from before the key is refused, so it counts although nothing is connected)
  const { connected, versions } = bridgeState();
  const old = (connected || versions?.refused) && versions && versions.cmp > 0;
  const client = clientDisplayName(versions?.client) ?? (lang === 'tr' ? 'Yapay zekâ uygulamanız' : 'Your AI app');
  const claudeDesktop = !versions?.client || isClaudeDesktop(versions.client);
  // set up by hand: the extension on top of it would add every tool twice
  const inConfig = !!status?.configured && !status.extension;
  const oldPart = old
    ? [h('div', { class: 'warnbox' }, h('strong', {}, L.oldH), h('p', {}, L.oldP(client)),
        ...(inConfig && claudeDesktop ? [h('p', {}, status?.configured === 'latest' ? L.restart : L.notLatest)] : [
          desktop?.claudeInstall && claudeDesktop ? h('p', {}, status?.serverReady ? L.oldReady : L.oldDesktop) : '',
          h('p', {}, L.oldNpx(clientDisplayName(versions?.client)))]))]
    : [];
  const desktopPart = inConfig
    ? [h('p', {}, `✓ ${L.inConfig}`), old && claudeDesktop ? '' : h('p', { class: 'muted' }, status?.configured === 'latest' ? L.restart : L.notLatest)]
    : desktop?.claudeInstall
    ? [h('p', {}, status?.extension ? `✓ ${L.inExtension}` : L.desktopP), status && !status.claudeDesktop ? h('p', { class: 'muted' }, L.noClaude) : '', h('button', { class: 'primary', onclick: () => install(false) }, status?.extension || (old && claudeDesktop) ? L.update : L.install), msg]
    : [h('p', { class: 'muted' }, L.browser)];
  const body = h('div', { style: { width: '560px', maxWidth: '90vw' } },
    h('p', {}, L.intro),
    ...oldPart,
    h('h4', NAME, L.desktopH), ...desktopPart,
    h('h4', NAME, L.codeH), copyRow(CODE),
    h('h4', NAME, L.codexH), h('p', { class: 'muted' }, L.codexP), copyRow(CODEX),
    h('h4', NAME, L.vscodeH), h('p', { class: 'muted' }, L.vscodeP), copyRow(VSCODE),
    h('h4', {}, h('span', NAME, 'Cursor, Gemini CLI, Windsurf'), L.otherH), h('p', { class: 'muted' }, L.otherP), copyRow(JSON_CFG));
  await modal(L.title, body, [{ label: lang === 'tr' ? 'Kapat' : 'Close' }]);
}
