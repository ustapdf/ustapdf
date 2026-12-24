// The files the page may read again or save over without a dialog: only those the user chose — in an open or
// save dialog, by dropping a file, by opening it from Explorer or the command line. The page names a path;
// this side decides whether it is one of those. Kept between sessions so the recent list and the reopened
// session still work.
const path = require('node:path');
const fs = require('node:fs');

const MAX = 400;
const key = (p) => { const r = path.resolve(String(p)); return process.platform === 'win32' ? r.toLowerCase() : r; };

function createKnownFiles(file) {
  let list = []; // most recent last
  let timer;
  let existed = false;
  if (file) {
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')).files.filter((x) => typeof x === 'string').slice(-MAX); existed = true; } catch { /* first run */ }
  }
  const save = () => {
    if (!file) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      fs.promises.mkdir(path.dirname(file), { recursive: true }).then(() => fs.promises.writeFile(file, JSON.stringify({ version: 1, files: list }))).catch(() => {});
    }, 300);
  };
  return {
    /** the store was there before this start (false: first run of a version that has it) */
    existed: () => existed,
    remember(p) {
      if (typeof p !== 'string' || !p || !path.isAbsolute(p) || /^[\\/]{2}[?.]/.test(p)) return;
      const k = key(p);
      list = list.filter((x) => x !== k);
      list.push(k);
      if (list.length > MAX) list = list.slice(-MAX);
      save();
    },
    has: (p) => typeof p === 'string' && !!p && list.includes(key(p)),
  };
}

module.exports = { createKnownFiles };
