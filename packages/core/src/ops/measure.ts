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
          const runs = para.replace(new RegExp(`<${p}:(tab|br)\\b[^>]*/>`, 'g'), `<${p}:t> </${p}:t>`).matchAll(new RegExp(`<${p}:t(?:\\s[^>]*)?>([^<]*)</${p}:t>`, 'g'));
          parts.push([...runs].map((m) => unxml(m[1])).join(''));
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

export interface TextKept { /** words in the source */ words: number; /** of those, found in the result */ kept: number; /** kept / words, 0..1 */ share: number }

/** Count the source's words in the result (each occurrence once). */
export function textKept(source: string, result: string): TextKept {
  const have = new Map<string, number>();
  for (const w of wordsOf(result)) have.set(w, (have.get(w) ?? 0) + 1);
  const src = wordsOf(source);
  let kept = 0;
  for (const w of src) { const n = have.get(w); if (n) { kept++; have.set(w, n - 1); } }
  return { words: src.length, kept, share: src.length ? kept / src.length : 0 };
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
