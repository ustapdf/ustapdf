/*
 * How much of a document's text reached the other side of a conversion: the words of the source are
 * counted in the result, which is read back from the file that was written. A measurement, not a rule.
 */
import { text, unzip } from './binary.js';
import { xlsxSheets } from './office.js';
import { parseNumber } from './structure.js';

const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

/** Words for comparing: letters lower-cased, numbers in one spelling ("1.250,00" and "1250" are the same). */
export function wordsOf(s: string): string[] {
  const out: string[] = [];
  for (const m of s.normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{M}]+|\d[\d.,]*\d|\d/gu)) {
    const w = m[0];
    if (/^\d/.test(w)) { const n = parseNumber(w); out.push(n === undefined ? w.replace(/[.,]/g, '') : String(n)); } else out.push(w);
  }
  return out;
}

/** The text of an Office or web file as a reader would see it; undefined for kinds that cannot be read here. */
export function textOfFile(kind: string | undefined, bytes: Uint8Array): string | undefined {
  try {
    if (kind === 'docx' || kind === 'pptx') {
      const files = unzip(bytes);
      const want = kind === 'docx' ? /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/;
      const p = kind === 'docx' ? 'w' : 'a';
      const parts: string[] = [];
      for (const [name, data] of files) {
        if (!want.test(name)) continue;
        // runs of one paragraph belong together (a word can be split over runs); paragraphs are apart
        for (const para of text(data).split(new RegExp(`</${p}:p>`))) {
          // (the signs of an equation, and what a picture of part of the page says)
          const more = kind === 'docx' ? [...para.matchAll(/<m:t(?:\s[^<>]*)?>([^<]*)<\/m:t>|<wp:docPr [^<>]*?descr="([^"<]*)"/g)].map((m) => unxml(m[1] ?? m[2])).join(' ') : '';
          const runs = para.replace(new RegExp(`<${p}:(tab|br)\\b[^<>]*/>`, 'g'), `<${p}:t> </${p}:t>`).matchAll(new RegExp(`<${p}:t(?:\\s[^<>]*)?>([^<]*)</${p}:t>`, 'g'));
          parts.push(`${[...runs].map((m) => unxml(m[1])).join('')}${more ? ` ${more}` : ''}`);
        }
      }
      return parts.join('\n');
    }
    if (kind === 'xlsx') return xlsxSheets(bytes).map((s) => s.rows.map((r) => r.join(' ')).join('\n')).join('\n');
    const s = new TextDecoder().decode(bytes);
    if (kind === 'html') return unxml(s.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '));
    if (kind === 'md' || kind === 'txt' || kind === 'csv') return s;
  } catch { /* unreadable: not measured */ }
  return undefined;
}

export interface TextKept {
  /** words in the source */ words: number; /** of those, found in the result */ kept: number; /** kept / words, 0..1 */ share: number;
  /** of the source's pairs of neighbouring words, the share that are neighbours in the result too (0..1): low when the text was put in another order */
  order: number;
  /**
   * Parts that stand in another place than in the source (two paragraphs or pages swapped, a column
   * read after the wrong one). Neighbouring words do not show this: a moved paragraph keeps all its
   * neighbours but two. Counted on word triples that occur once in the source and once in the
   * result: `moved` is the smallest share of them that must be taken out for the rest to stand in
   * the source's order (0..1), `parts` the number of runs they form. Absent when fewer than
   * ten such triples exist (very short or very repetitive text): then it cannot be told.
   */
  moved?: number; parts?: number;
}

/**
 * Count the source's words in the result (each occurrence once), and how much of their order is kept.
 * A word the source breaks at a line end ("düzen-" + "leme") counts as kept when the result has it whole.
 */
export function textKept(source: string, result: string): TextKept {
  const res = wordsOf(result);
  const have = new Map<string, number>();
  for (const w of res) have.set(w, (have.get(w) ?? 0) + 1);
  const take = (w: string) => { const n = have.get(w); if (!n) return false; have.set(w, n - 1); return true; };
  const src = wordsOf(source);
  const found = src.map(take);
  for (let i = 0; i + 1 < src.length; i++) if (!found[i] && !found[i + 1] && take(src[i] + src[i + 1])) { found[i] = found[i + 1] = true; i++; }
  const kept = found.filter(Boolean).length;
  // order: neighbours in the source that are neighbours in the result
  const pairs = new Map<string, number>();
  for (let i = 0; i + 1 < res.length; i++) { const k = `${res[i]}\u0000${res[i + 1]}`; pairs.set(k, (pairs.get(k) ?? 0) + 1); }
  let near = 0;
  for (let i = 0; i + 1 < src.length; i++) { const k = `${src[i]}\u0000${src[i + 1]}`, n = pairs.get(k); if (n) { near++; pairs.set(k, n - 1); } }
  return { words: src.length, kept, share: src.length ? kept / src.length : 0, order: src.length > 1 ? near / (src.length - 1) : 1, ...movedParts(src, res) };
}

export interface PageKept { page: number; /** words on the page */ words: number; /** of those, found in the result */ kept: number }

/**
 * The same count page by page: which pages of the source came through whole and which did not. Each word of the
 * result is counted once, for the first page that has it, so the pages add up to what textKept counts.
 */
export function keptByPage(pages: { page: number; text: string }[], result: string): PageKept[] {
  const have = new Map<string, number>();
  for (const w of wordsOf(result)) have.set(w, (have.get(w) ?? 0) + 1);
  const take = (w: string) => { const n = have.get(w); if (!n) return false; have.set(w, n - 1); return true; };
  return pages.map((p) => {
    const src = wordsOf(p.text);
    const found = src.map(take);
    for (let i = 0; i + 1 < src.length; i++) if (!found[i] && !found[i + 1] && take(src[i] + src[i + 1])) { found[i] = found[i + 1] = true; i++; }
    return { page: p.page, words: src.length, kept: found.filter(Boolean).length };
  });
}

/** Where the source's unique word triples stand in the result, and which of them are out of the source's order. */
function movedParts(src: string[], res: string[]): { moved?: number; parts?: number } {
  const key = (w: string[], i: number) => `${w[i]}\u0000${w[i + 1]}\u0000${w[i + 2]}`;
  const at = (w: string[]) => {
    const m = new Map<string, number>(); // triple → its place, or -1 when it occurs more than once
    for (let i = 0; i + 2 < w.length; i++) { const k = key(w, i); m.set(k, m.has(k) ? -1 : i); }
    return m;
  };
  const inSrc = at(src), inRes = at(res);
  const place: number[] = []; // the result's place of each anchor, in the source's order
  for (let i = 0; i + 2 < src.length; i++) {
    const k = key(src, i), j = inRes.get(k);
    if (inSrc.get(k) === i && j !== undefined && j >= 0) place.push(j);
  }
  if (place.length < 10) return {};
  // the longest run of anchors that rise in the result: these stand in the source's order
  const tails: number[] = [], tailAt: number[] = [], prev = new Array<number>(place.length).fill(-1);
  for (let i = 0; i < place.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < place[i]) lo = mid + 1; else hi = mid; }
    tails[lo] = place[i]; tailAt[lo] = i; prev[i] = lo ? tailAt[lo - 1] : -1;
  }
  const kept = new Uint8Array(place.length);
  for (let i = tailAt[tails.length - 1]; i >= 0; i = prev[i]) kept[i] = 1;
  let parts = 0;
  for (let i = 0; i < place.length; i++) if (!kept[i] && (i === 0 || kept[i - 1] || place[i] < place[i - 1])) parts++;
  return { moved: 1 - tails.length / place.length, parts };
}

/** Tables in a written file. */
export function tablesIn(kind: string, bytes: Uint8Array): number | undefined {
  try {
    if (kind === 'docx') return (text(unzip(bytes).get('word/document.xml')).match(/<w:tbl>/g) ?? []).length;
    const s = new TextDecoder().decode(bytes);
    if (kind === 'html') return (s.match(/<table\b/gi) ?? []).length;
    if (kind === 'md') return (s.match(/^\|(\s*:?-+:?\s*\|)+\s*$/gm) ?? []).length;
  } catch { /* not counted */ }
  return undefined;
}
