// A problem report must not carry anything of the user's document or computer.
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
