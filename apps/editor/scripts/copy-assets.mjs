// Copy runtime assets (pdf.js fonts/cmaps/wasm, Noto Sans) into public/ so they ship with the app.
import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const pub = path.resolve(import.meta.dirname, '../public');
const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json'));
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  const src = path.join(pdfjs, d);
  if (existsSync(src)) cpSync(src, path.join(pub, 'pdfjs', d), { recursive: true });
}
const coreReq = createRequire(require.resolve('@ustapdf/core'));
const noto = path.dirname(coreReq.resolve('@expo-google-fonts/noto-sans/package.json'));
mkdirSync(path.join(pub, 'fonts'), { recursive: true });
for (const [dir, file] of [['400Regular', 'NotoSans_400Regular.ttf'], ['700Bold', 'NotoSans_700Bold.ttf'], ['400Regular_Italic', 'NotoSans_400Regular_Italic.ttf'], ['700Bold_Italic', 'NotoSans_700Bold_Italic.ttf']]) {
  cpSync(path.join(noto, dir, file), path.join(pub, 'fonts', file));
}
console.log('assets copied to', pub);
