// The Explorer right-click entry "Make a PDF with UstaPDF" (written by the installer, build/installer.nsh)
// starts the program with `--to-pdf "<file>"`. Here: which files that may be, and reading them from the command line.
const path = require('node:path');

/** File types the entry is offered for: what the editor can turn into a PDF without other programs. */
const CONVERT_EXTS = ['jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'webp', 'gif', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'html', 'htm', 'eml', 'msg', 'epub'];
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'webp', 'gif']);
const extOf = (p) => path.extname(String(p)).slice(1).toLowerCase();

/** The files after each `--to-pdf`: full paths of a type we convert; anything else is left out. */
function convertArgs(argv) {
  const out = [];
  const list = Array.isArray(argv) ? argv.slice(1) : [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== '--to-pdf') continue;
    const p = list[i + 1];
    if (typeof p === 'string' && !p.startsWith('-') && path.isAbsolute(p) && CONVERT_EXTS.includes(extOf(p))) out.push(p);
    i++;
  }
  return out;
}

module.exports = { CONVERT_EXTS, convertArgs, isImage: (p) => IMAGE_EXTS.has(extOf(p)) };
