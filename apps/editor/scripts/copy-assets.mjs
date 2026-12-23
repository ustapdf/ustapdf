// Copy runtime assets (pdf.js fonts/cmaps/wasm, Noto Sans) into public/ so they ship with the app.
import { cpSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const pub = path.resolve(import.meta.dirname, '../public');
const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json'));
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  const src = path.join(pdfjs, d);
  if (existsSync(src)) cpSync(src, path.join(pub, 'pdfjs', d), { recursive: true });
}
// the icons of note comments (pdf.js draws them as pictures): without them a note shows as a broken image
const icons = path.join(pdfjs, 'web', 'images');
if (existsSync(icons)) {
  mkdirSync(path.join(pub, 'pdfjs', 'images'), { recursive: true });
  for (const f of readdirSync(icons)) if (/^annotation-.*\.svg$/.test(f)) cpSync(path.join(icons, f), path.join(pub, 'pdfjs', 'images', f));
}
const coreReq = createRequire(require.resolve('@ustapdf/core'));
const noto = path.dirname(coreReq.resolve('@expo-google-fonts/noto-sans/package.json'));
mkdirSync(path.join(pub, 'fonts'), { recursive: true });
for (const [dir, file] of [['400Regular', 'NotoSans_400Regular.ttf'], ['700Bold', 'NotoSans_700Bold.ttf'], ['400Regular_Italic', 'NotoSans_400Regular_Italic.ttf'], ['700Bold_Italic', 'NotoSans_700Bold_Italic.ttf']]) {
  cpSync(path.join(noto, dir, file), path.join(pub, 'fonts', file));
}
// Noto Serif and Noto Sans Mono: Turkish and other non-Latin-1 text in serif / monospace documents
for (const [pkg, prefix, dirs] of [['noto-serif', 'NotoSerif', ['400Regular', '700Bold', '400Regular_Italic', '700Bold_Italic']], ['noto-sans-mono', 'NotoSansMono', ['400Regular', '700Bold']]]) {
  const base = path.dirname(coreReq.resolve(`@expo-google-fonts/${pkg}/package.json`));
  for (const dir of dirs) cpSync(path.join(base, dir, `${prefix}_${dir}.ttf`), path.join(pub, 'fonts', `${prefix}_${dir}.ttf`));
}
console.log('assets copied to', pub);
