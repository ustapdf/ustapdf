/**
 * Choosing between the readings of two languages.
 *
 * With several languages (tur+eng) the recogniser reads each word with one of them and takes the next one only when it
 * is not content. A language that does not have a letter reads the nearest one it has, and is as sure of it: English
 * reads "Kış" as "Kis" with 93 of 100, Turkish reads "quarterly" as "guarterly". Nothing in that answer shows it. So
 * the page is read once more with the language that has the letters, by itself, and where the two readings are the same word
 * but for such letters, the one that has them counts: if it is surer, or as sure and among words of its own language.
 */
import type { Engine, OcrWord } from '../engine.js';

const OWN = /[ıøłđħßæœþð]/iu;
/** Letters with a mark (ş, ü, é) and those only some languages have. */
const marks = (s: string) => [...s.normalize('NFC')].filter((c) => /\p{Script=Latin}/u.test(c) && (/\p{M}/u.test(c.normalize('NFD')) || OWN.test(c))).length;
/** The word as a language without those letters would read it. The case stays: "İs" is not another reading of "is". */
const bare = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
const noQ = (s: string) => s.replace(/q/g, 'g').replace(/Q/g, 'O');
/** Surer by this much: taken whatever stands around it. Less sure by no more than that: taken among its like. */
const SURER = 3, NEAR = 2;
/** Words on each side that tell the language. */
const AROUND = 6;

const over = (a: OcrWord['bbox'], b: OcrWord['bbox']) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0.7 * Math.max(a.x1 - a.x0, b.x1 - b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);

/** For each word the one another reading has in its place. */
function pairs(words: OcrWord[], other: OcrWord[]): (OcrWord | undefined)[] {
  const ROW = 40, rows = new Map<number, OcrWord[]>();
  for (const w of other) for (let r = Math.floor(w.bbox.y0 / ROW); r <= Math.floor(w.bbox.y1 / ROW); r++) { const row = rows.get(r); if (row) row.push(w); else rows.set(r, [w]); }
  return words.map((w) => rows.get(Math.floor((w.bbox.y0 + w.bbox.y1) / 2 / ROW))?.find((x) => over(x.bbox, w.bbox)));
}

/** Above 0: the words around this one are of a language with marked letters; below: of one without. */
function around(words: OcrWord[], i: number): number {
  let n = 0;
  for (let k = Math.max(0, i - AROUND); k <= Math.min(words.length - 1, i + AROUND); k++) if (k !== i) n += marks(words[k].text) ? 1 : /[qwx]|th|ck/i.test(words[k].text) ? -1 : 0;
  return n;
}

/** Take from `other` the words it reads better. `gains`: does the second reading have a letter the first could not have? */
function better(words: OcrWord[], other: OcrWord[], gains: (had: string, has: string) => boolean, among: (around: number) => boolean): OcrWord[] {
  const pair = pairs(words, other);
  return words.map((w, i) => {
    const o = pair[i];
    if (!o || o.text === w.text || !gains(w.text, o.text)) return w;
    const by = o.confidence - w.confidence;
    return by >= SURER || (by >= -NEAR && among(around(words, i))) ? { ...w, text: o.text, confidence: o.confidence } : w;
  });
}
export const withMarks = (words: OcrWord[], other: OcrWord[]) => better(words, other, (had, has) => marks(has) > marks(had) && bare(has) === bare(had), (n) => n > 0);
export const withQ = (words: OcrWord[], other: OcrWord[]) => better(words, other, (had, has) => /q/i.test(has) && !/q/i.test(had) && noQ(has) === noQ(had), (n) => n < 0);

/** Languages in Latin letters with marked ones among them: those that lose them to English. */
const MARKED = new Set('tur aze uzb deu frk fra frm spa spa_old por ita ita_old cat glg ron hun pol ces slk slv hrv srp_latn bos swe nor dan fin isl est lav lit sqi vie eus gle cym mlt oci bre lat'.split(' '));
/** whether the last page needed the second reading: then it starts together with the first one of the next page */
const needed = new WeakMap<object, string>();

/** The words of a page image, each read by the language it is written in. */
export async function readWords(e: Engine, image: Uint8Array, lang: string): Promise<OcrWord[]> {
  const langs = lang.toLowerCase().split('+'), marked = langs.filter((l) => MARKED.has(l));
  if (langs.length < 2 || !marked.length || !langs.includes('eng')) return e.ocr!(image, lang);
  const key = marked.join('+');
  // (the recogniser does not start on a failure here: the first reading stands by itself)
  const again = (l: string) => e.ocr!(image, l).catch(() => [] as OcrWord[]);
  const early = needed.get(e) === key ? again(key) : undefined;
  let words = await e.ocr!(image, lang);
  if (words.some((w) => marks(w.text))) {
    needed.set(e, key);
    words = withMarks(words, await (early ?? again(key)));
  } else { needed.delete(e); await early; }
  if (langs.includes('tur') && words.some((w, i) => /gu|^Ou/i.test(w.text) && !marks(w.text) && around(words, i) < 0)) words = withQ(words, await again('eng'));
  return words;
}
