/*
 * Makes the documents of docs/acceptance: PDF/A files written by UstaPDF, for trying whether the
 * systems people upload to (UYAP, e-Devlet, KEP, e-Arşiv) take them (#11). Each one is checked with
 * veraPDF before it is written. Run: npx tsx test/acceptance.ts   (from packages/mcp)
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { callTool } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';

const out = path.resolve(import.meta.dirname, '../../../docs/acceptance');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-acceptance-'));
const TEXT = `# UstaPDF kabul denemesi belgesi

Bu belge UstaPDF ile üretilmiştir ve yalnızca bir yükleme denemesi içindir. Gerçek bir kişiye, kuruma ya da işleme ait bilgi içermez.

## Türkçe harfler

Çığ, öğle, şiir, üzüm, ıslak, İstanbul, ĞÜŞİÖÇ, ğüşiöç. Fiyat: 1.250,50 TL (bin iki yüz elli lira elli kuruş).

## Tablo

| Sıra | Açıklama | Tutar |
|---|---|---|
| 1 | Deneme satırı | 100,00 |
| 2 | İkinci deneme satırı | 250,50 |
| 3 | Toplam | 350,50 |

## Liste

- Birinci madde
- İkinci madde
- Üçüncü madde
`;

const rows: string[] = [];
async function make(file: string, what: string, steps: (ctx: Awaited<ReturnType<typeof createNodeContext>>, call: (n: string, a?: object) => Promise<any>) => Promise<void>) {
  const ctx = await createNodeContext({ root: tmp, origin: 'acceptance' });
  const call = async (n: string, a: object = {}) => { const r = await callTool(n, a, ctx); if (r.isError) throw new Error(`${n}: ${r.text}`); return r; };
  await steps(ctx, call);
  const chk = await call('check_pdfa');
  const verdict = /✓[^\n]*compliant|is compliant|PDF\/A-\d[abu][^\n]*✓/i.test(chk.text) && !/NOT compliant/.test(chk.text) ? 'uygun' : 'UYGUN DEĞİL';
  await call('save_pdf', { path: path.join(tmp, file) });
  await fs.copyFile(path.join(tmp, file), path.join(out, file));
  const size = (await fs.stat(path.join(out, file))).size;
  rows.push(`| \`${file}\` | ${what} | ${verdict} | ${(size / 1024).toFixed(0)} KB |`);
  console.log(file, '→', chk.text.split('\n')[0].slice(0, 140));
}

await make('ustapdf-pdfa-2b-metin.pdf', 'PDF/A-2b · metin, tablo, liste', async (_c, call) => { await call('text_to_pdf', { text: TEXT, name: 'metin.pdf', title: 'UstaPDF kabul denemesi' }); await call('convert_to_pdfa', { level: '2b' }); });
await make('ustapdf-pdfa-2u-metin.pdf', 'PDF/A-2u · aynı belge', async (_c, call) => { await call('text_to_pdf', { text: TEXT, name: 'metin.pdf', title: 'UstaPDF kabul denemesi' }); await call('convert_to_pdfa', { level: '2u' }); });
await make('ustapdf-pdfa-3b-ekli.pdf', 'PDF/A-3b · içinde bir ek dosya (ek.txt)', async (_c, call) => {
  await fs.writeFile(path.join(tmp, 'ek.txt'), 'UstaPDF kabul denemesi: ek dosya.\n');
  await call('text_to_pdf', { text: TEXT, name: 'ekli.pdf', title: 'UstaPDF kabul denemesi (ekli)' });
  await call('add_attachment', { path: path.join(tmp, 'ek.txt') });
  await call('convert_to_pdfa', { level: '3b' });
});
await make('ustapdf-pdfa-2b-tarama.pdf', 'PDF/A-2b · taranmış sayfa (resim) ve tanınmış görünmez metin katmanı', async (ctx, call) => {
  await call('text_to_pdf', { text: TEXT, name: 'kaynak.pdf' });
  const png = await ctx.engine!.renderPage(ctx.ws.get().bytes, 1, { dpi: 150 });
  await fs.writeFile(path.join(tmp, 'sayfa.png'), png.data);
  await call('close_document');
  await call('images_to_pdf', { paths: [path.join(tmp, 'sayfa.png')], size: 'A4', name: 'tarama.pdf' });
  await call('ocr', { lang: 'tur' });
  await call('set_metadata', { title: 'UstaPDF kabul denemesi (tarama)' });
  await call('convert_to_pdfa', { level: '2b' });
});
await make('ustapdf-pdfa-2b-imzali-TEST.pdf', 'PDF/A-2b · PAdES imzalı. **Deneme sertifikası** (kendinden imzalı, nitelikli değil): imzanın biçimi denenir, imza güvenilir sayılmaz', async (_c, call) => {
  await call('create_certificate', { name: 'UstaPDF Deneme Sertifikasi', password: 'deneme', path: path.join(tmp, 'deneme.p12') });
  await call('text_to_pdf', { text: TEXT, name: 'imzali.pdf', title: 'UstaPDF kabul denemesi (imzalı)' });
  await call('convert_to_pdfa', { level: '2b' });
  await call('sign_pdf', { certificatePath: path.join(tmp, 'deneme.p12'), password: 'deneme', reason: 'Kabul denemesi' });
});

await fs.writeFile(path.join(out, 'README.md'), `# Kabul denemesi belgeleri

UstaPDF'in ürettiği PDF/A dosyaları. Gerçek bilgi içermezler. Her biri yazılmadan önce veraPDF ile denetlendi (\`check_pdfa\`).

| Dosya | Ne | veraPDF | Boyut |
|---|---|---|---|
${rows.join('\n')}

Nasıl kullanılacağı: [docs/ACCEPTANCE.md](../ACCEPTANCE.md). Yeniden üretmek için: \`cd packages/mcp && npx tsx test/acceptance.ts\`.
`);
await terminateOcr();
await fs.rm(tmp, { recursive: true, force: true });
console.log(rows.join('\n'));
process.exit(0);
