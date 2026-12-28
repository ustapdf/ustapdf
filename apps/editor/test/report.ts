// A problem report must not carry anything of the user's document or computer.
import { toolJsonSchema, tools } from '@ustapdf/core';
import { choiceName } from '../src/choices';
import { toolHelp } from '../src/toolhelp';
import { systemName, withoutPrivate } from '../src/report-text';

let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };
const gone = (message: string, secret: RegExp, keeps: RegExp, names: string[] = []) => { const s = withoutPrivate(message, names); check(!secret.test(s) && keeps.test(s), `${message.slice(0, 60)} → ${s.slice(0, 90)}`); };

gone('File "Ayşe rapor.pdf" is not available. Available: gizli dosya.pdf, b.docx', /Ayşe|rapor|gizli|b\.docx/, /is not available/, ['gizli dosya.pdf']);
gone('Text “Ahmet Yılmaz” not found on page 3', /Ahmet|Yılmaz/, /not found on page 3/);
gone("ENOENT: no such file or directory, open 'C:\\Users\\Ayşe Kaya\\Belgeler\\maaş.pdf'", /Ayşe|Kaya|maaş/, /ENOENT: no such file/);
gone('cannot read C:\\Users\\Ayşe Kaya\\Belgeler\\maaş bordrosu.pdf', /Ayşe|Kaya|maaş|bordro/, /cannot read/);
gone('cannot read /home/ayse/belge.pdf', /ayse|belge/, /cannot read/);
gone('cannot read \\\\sunucu\\ortak\\bordro.pdf', /sunucu|bordro/, /cannot read/);
gone('mail to ayse@example.com failed', /ayse|example/, /mail to .* failed/);
gone('IBAN TR12 0006 4000 0011 2345 6789 01 and 0532 123 45 67', /0006|6789|0532|45 67/, /IBAN/);
gone('fetch https://example.com/a?token=abc failed', /token|example/, /fetch .* failed/);
gone('«Gizli başlık» bulunamadı, `anahtar` yok', /Gizli|anahtar/, /bulunamadı/);
gone('"Sözleşme" belgesinin 2. sayfası okunamadı', /Sözleşme/, /2\. sayfası okunamadı/, ['Sözleşme']);
// every choice in a form has a name in both languages: no "top-left" in a Turkish window
const bare = tools.flatMap((tl) => Object.entries((toolJsonSchema(tl).properties ?? {}) as Record<string, { enum?: unknown[] }>).flatMap(([key, p]) => (p.enum ?? []).filter((v) => choiceName(tl.name, String(v), true) === String(v) && !/^(PDF|IBAN|WebP|TIFF|UstaPDF)$/.test(String(v))).map((v) => `${tl.name}.${key}=${v}`)));
check(!bare.length, `choices without a name: ${bare.join(' ') || 'none'}`);
const machine = /\w=\w|\b[a-z]+_[a-z_]+\b|\b(true|false|null|JSON|base64|dryRun)\b/, spoken = tools.map((tl) => [tl.name, toolHelp(tl.name, '', 'tr')]);
check(spoken.every(([, x]) => x.length > 15 && x.length < 230 && !machine.test(x)), `every tool is explained in plain Turkish: ${spoken.filter(([, x]) => x.length <= 15 || x.length >= 230 || machine.test(x)).map(([n]) => n).join(' ') || 'all'}`);
check(withoutPrivate('This file is damaged: page 4 of 12 cannot be read') === 'This file is damaged: page 4 of 12 cannot be read', 'a message that holds nothing private stays as it is');
check(withoutPrivate("The page can't be read; it doesn't open") === "The page can't be read; it doesn't open", 'apostrophes are not quotation marks');
check(!/gizli/.test(withoutPrivate(`${'word '.repeat(395)}"${'gizli '.repeat(50)}"`)), 'a quotation cut in two is left out');
const t0 = Date.now();
withoutPrivate(`${'"'.repeat(20000)}${'a/'.repeat(20000)}${'1 '.repeat(20000)}${'x'.repeat(50000)}@`);
check(Date.now() - t0 < 4000, `a very long message is cut quickly (${Date.now() - t0} ms)`);
check(systemName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Electron/38.0 Safari/537.36') === 'Windows 10/11', 'the system is named, no more than that');
check(systemName('Mozilla/5.0 (Linux; Android 15; SM-S928B Build/AP3A) Chrome/140') === 'Android 15 (browser)', 'the model of the phone is left out');
if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
