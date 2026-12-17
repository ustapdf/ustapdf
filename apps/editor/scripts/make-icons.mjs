// Render build/icon.svg into the PNG sizes used by electron-builder, the Microsoft Store (appx) and the .mcpb bundle.
// Run: node apps/editor/scripts/make-icons.mjs   (needs @napi-rs/canvas, already a dependency of @ustapdf/mcp)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve(import.meta.dirname, '../../../packages/mcp/package.json'));
const { createCanvas, Image } = require('@napi-rs/canvas');
const build = path.resolve(import.meta.dirname, '../build');
const svg = readFileSync(path.join(build, 'icon.svg'));

function render(w, h, iconSize, bg) {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  if (bg) { g.fillStyle = bg; g.fillRect(0, 0, w, h); }
  const img = new Image();
  img.src = svg;
  g.drawImage(img, (w - iconSize) / 2, (h - iconSize) / 2, iconSize, iconSize);
  return c.toBuffer('image/png');
}
const out = (rel, buf) => { const p = path.join(build, rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, buf); console.log(rel); };

out('icon.png', render(1024, 1024, 1024));
// Microsoft Store tiles (electron-builder build/appx naming)
out('appx/StoreLogo.png', render(50, 50, 50));
out('appx/Square44x44Logo.png', render(44, 44, 44));
out('appx/Square150x150Logo.png', render(150, 150, 120));
out('appx/Wide310x150Logo.png', render(310, 150, 120));
out('appx/LargeTile.png', render(310, 310, 248));
out('appx/SmallTile.png', render(71, 71, 60));
// .mcpb bundle icon
writeFileSync(path.resolve(import.meta.dirname, '../../../packaging/mcpb/icon.png'), render(512, 512, 512));
console.log('packaging/mcpb/icon.png');
