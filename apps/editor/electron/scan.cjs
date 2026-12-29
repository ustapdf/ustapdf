// Scanning straight from a scanner (Windows, through WIA, the interface every Windows scanner driver offers).
// The work is done by a fixed PowerShell script; what the editor asks for reaches it only as checked
// environment variables, never as script text.
const { execFile } = require('node:child_process');
const { powershell } = require('./sysexe.cjs');
const { track } = require('./leftovers.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const PNG = '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}';
const DPIS = [100, 150, 200, 300, 600];
const INTENT = { color: 1, gray: 2, bw: 4 };

const LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
trap { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; [Console]::Error.WriteLine(('HRESULT {0:X8} ' -f $e.HResult) + $e.Message); exit 1 }
$dm = New-Object -ComObject WIA.DeviceManager
foreach ($d in $dm.DeviceInfos) {
  # cameras and video devices are not scanners
  if ($d.Type -eq 2 -or $d.Type -eq 3) { continue }
  $name = ''
  try { $name = $d.Properties.Item('Name').Value } catch {}
  Write-Output ('DEVICE ' + $d.DeviceID + [char]9 + $name)
}`;

const SCAN_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
trap { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; [Console]::Error.WriteLine(('HRESULT {0:X8} ' -f $e.HResult) + $e.Message); exit 1 }
$dm = New-Object -ComObject WIA.DeviceManager
$info = $null
foreach ($d in $dm.DeviceInfos) { if ($d.DeviceID -eq $env:USTA_SCAN_DEVICE) { $info = $d } }
if (-not $info) { throw 'The scanner was not found.' }
$dev = $info.Connect()
$dpi = [int]$env:USTA_SCAN_DPI
$intent = [int]$env:USTA_SCAN_INTENT
$feeder = $env:USTA_SCAN_SOURCE -eq 'feeder'
function SetProp($props, $id, $value) { foreach ($p in $props) { if ($p.PropertyID -eq $id) { try { $p.Value = $value } catch {} } } }
# where the paper is: the feeder (1) or the glass (2)
if ($feeder) { SetProp $dev.Properties 3088 1 } else { SetProp $dev.Properties 3088 2 }
$n = 0
while ($true) {
  $item = $dev.Items.Item(1)
  # the kind of picture first (it resets the resolution), then the resolution
  SetProp $item.Properties 6146 $intent
  SetProp $item.Properties 6147 $dpi
  SetProp $item.Properties 6148 $dpi
  try { $img = $item.Transfer('${PNG}') } catch { if ($n -gt 0) { break } else { throw } }
  $n++
  if ($img.FormatID -ne '${PNG}') {
    $ip = New-Object -ComObject WIA.ImageProcess
    $ip.Filters.Add($ip.FilterInfos.Item('Convert').FilterID)
    $ip.Filters.Item(1).Properties.Item('FormatID').Value = '${PNG}'
    $img = $ip.Apply($img)
  }
  $file = Join-Path $env:USTA_SCAN_DIR ('page-{0:D4}.png' -f $n)
  $img.SaveFile($file)
  Write-Output ('PAGE ' + $file)
  # the glass holds one sheet; the feeder goes on until it is empty
  if (-not $feeder -or $n -ge 200) { break }
}`;

/** What the editor may ask for, checked. Throws when no scanner is named. */
function scanOptions(o) {
  o = o && typeof o === 'object' ? o : {};
  const device = typeof o.device === 'string' ? o.device.trim() : '';
  if (!device || device.length > 300 || /[\r\n\0]/.test(device)) throw new Error('no scanner chosen');
  return {
    device,
    dpi: DPIS.includes(Number(o.dpi)) ? Number(o.dpi) : 300,
    color: Object.prototype.hasOwnProperty.call(INTENT, o.color) ? o.color : 'color',
    source: o.source === 'feeder' ? 'feeder' : 'flatbed',
  };
}

/** The environment the scan script reads its settings from. */
const scanEnv = (opts, dir) => ({ USTA_SCAN_DEVICE: opts.device, USTA_SCAN_DPI: String(opts.dpi), USTA_SCAN_INTENT: String(INTENT[opts.color]), USTA_SCAN_SOURCE: opts.source, USTA_SCAN_DIR: dir });

/** "DEVICE <id>\t<name>" lines → scanners. */
function parseDevices(out) {
  return String(out).split(/\r?\n/).map((l) => /^DEVICE ([^\t]+)\t(.*)$/.exec(l)).filter(Boolean).map((m) => ({ id: m[1].trim(), name: m[2].trim() || m[1].trim() }));
}
/** "PAGE <file>" lines → the files, in order; only files inside the folder we gave. */
function parsePages(out, dir) {
  const root = path.resolve(dir) + path.sep;
  return String(out).split(/\r?\n/).map((l) => /^PAGE (.+)$/.exec(l)).filter(Boolean).map((m) => path.resolve(m[1].trim())).filter((f) => f.startsWith(root) && /page-\d{4}\.png$/.test(f));
}
/** What went wrong, in words a person can use (WIA answers with numbers). */
function scanError(text) {
  const t = String(text);
  if (/80210003/i.test(t)) return 'There is no paper in the feeder.';
  if (/80210006|8021000A/i.test(t)) return 'The scanner is busy or not ready.';
  if (/80210005|80210015/i.test(t)) return 'The scanner is switched off or not connected.';
  if (/80210064/i.test(t)) return 'The scan was cancelled at the scanner.';
  const m = /^HRESULT [0-9A-F]{8} (.+?)(?:\r?\n|$)/m.exec(t) || /Exception calling[^:]*: "([^"]+)"|^(.+?)(?:\r?\n|$)/.exec(t.trim());
  return (m && (m[1] || m[2]) || 'The scan failed.').slice(0, 300);
}

const ps = (script, env, timeout) => new Promise((resolve) => {
  track(execFile(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout, maxBuffer: 4e6, env: { ...process.env, ...env } },
    (err, out, errOut) => resolve({ ok: !err, out: String(out || ''), err: String(errOut || (err && err.message) || '') })));
});

function register(ipcMain) {
  ipcMain.handle('ustapdf:scanners', async () => {
    if (process.platform !== 'win32') return { supported: false, scanners: [] };
    const r = await ps(LIST_SCRIPT, {}, 20000);
    return { supported: true, scanners: parseDevices(r.out), error: r.ok ? undefined : scanError(r.err) };
  });
  ipcMain.handle('ustapdf:scan', async (_e, o) => {
    if (process.platform !== 'win32') return { ok: false, error: 'Scanning is available on Windows.' };
    let opts;
    try { opts = scanOptions(o); } catch (e) { return { ok: false, error: e.message }; }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-scan-'));
    try {
      const r = await ps(SCAN_SCRIPT, scanEnv(opts, dir), opts.source === 'feeder' ? 20 * 60000 : 5 * 60000);
      const pages = [];
      for (const f of parsePages(r.out, dir)) pages.push({ name: path.basename(f), data: new Uint8Array(await fs.readFile(f)) });
      if (!pages.length) return { ok: false, error: scanError(r.err) };
      return { ok: true, pages };
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

module.exports = { register, scanOptions, scanEnv, parseDevices, parsePages, scanError, DPIS };
