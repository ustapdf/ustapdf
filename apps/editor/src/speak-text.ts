/*
 * What is read aloud, and where it stands: the text of a page as sentences in reading order, each with the
 * places on the page it covers, so that the sentence being spoken can be shown.
 */
import { structure, type PageText } from '@ustapdf/core';

export interface Spoken { text: string; rects: { x: number; y: number; width: number; height: number }[] }

interface Ch { c: string; line: number; x0: number; x1: number }

/** After these a full stop does not end the sentence ("Dr. Ayşe", "No. 5", "vb. şeyler"). */
const SHORT = new Set(['dr', 'prof', 'doç', 'av', 'sn', 'no', 'vb', 'vs', 'bkz', 'mr', 'mrs', 'ms', 'st', 'inc', 'ltd', 'şti', 'tic', 'san', 'a.ş', 'fig', 'eq', 'art', 'md', 'yy', 'tel', 'örn', 'approx', 'ca', 'cf', 'e.g', 'i.e', 'etc']);

export function sentencesOf(pt: PageText): Spoken[] {
  const all = structure.buildLines(pt);
  // a lone page number at the head or foot of the page is not read
  const lines = all.filter((l) => !((l.y + l.height < pt.height * 0.07 || l.y > pt.height * 0.93) && /^[\divxlc\s\-–—./|]+$/i.test(l.text)));
  const right = new Map<number, number>(); // where the text of each part of the page ends
  for (const l of lines) right.set(l.region, Math.max(right.get(l.region) ?? 0, l.x1));
  const flow: (Ch | 'break')[] = [];
  lines.forEach((l, k) => {
    // the letters of the line, each where it stands (spread evenly over its run)
    let prev: number | undefined;
    for (const it of [...l.items].sort((a, b) => a.x - b.x)) {
      const s = [...it.str];
      if (!s.length) continue;
      if (prev !== undefined && it.x - prev > l.fontSize * 0.15 && it.str[0] !== ' ') flow.push({ c: ' ', line: k, x0: prev, x1: it.x });
      const w = it.width / s.length;
      s.forEach((c, i) => flow.push({ c, line: k, x0: it.x + i * w, x1: it.x + (i + 1) * w }));
      prev = it.x + it.width;
    }
    const next = lines[k + 1];
    if (!next) return;
    const text = l.text.trim(), after = next.text.trim();
    // the line ends its block: another part of the page, a gap, another size of type, or a short line before a capital
    const short = l.x1 < (right.get(l.region) ?? l.x1) - l.fontSize * 3 && /^[\p{Lu}\d"“'(«]/u.test(after);
    const ends = next.region !== l.region || next.y - (l.y + l.height) > l.height * 0.9 || Math.abs(next.fontSize - l.fontSize) > l.fontSize * 0.15 || short;
    if (ends) { flow.push('break'); return; }
    // a word divided at the end of the line is one word
    if (/\p{L}[-‐]$/u.test(text) && /^\p{Ll}/u.test(after)) { flow.pop(); return; }
    flow.push({ c: ' ', line: k, x0: l.x1, x1: l.x1 });
  });

  const out: Spoken[] = [];
  let cur: Ch[] = [];
  const close = () => {
    const text = cur.map((c) => c.c).join('').replace(/\s+/g, ' ').trim();
    if (/[\p{L}\p{N}]/u.test(text)) {
      const by = new Map<number, Ch[]>();
      for (const c of cur) if (c.c.trim()) by.set(c.line, [...(by.get(c.line) ?? []), c]);
      out.push({ text, rects: [...by].map(([k, cs]) => { const x = Math.min(...cs.map((c) => c.x0)); return { x, y: lines[k].y, width: Math.max(...cs.map((c) => c.x1)) - x, height: lines[k].height }; }) });
    }
    cur = [];
  };
  for (let i = 0; i < flow.length; i++) {
    const f = flow[i];
    if (f === 'break') { close(); continue; }
    cur.push(f);
    if (!/[.!?…]/.test(f.c)) continue;
    // the end of a sentence: what follows (after closing marks and a space) begins a new one
    let j = i + 1;
    while (flow[j] !== 'break' && flow[j] && /["”’')\]»]/.test((flow[j] as Ch).c)) j++;
    const sp = flow[j];
    if (sp === undefined || sp === 'break') continue; // the block ends anyway
    if (sp.c.trim()) continue; // "3.5", "a.b"
    let k = j;
    while (flow[k] !== 'break' && flow[k] && !(flow[k] as Ch).c.trim()) k++;
    const first = flow[k];
    if (first === undefined || first === 'break' || !/[\p{Lu}\d"“'(«]/u.test(first.c)) continue;
    if (f.c === '.') {
      const word = /([\p{L}.]+)\.$/u.exec(cur.map((c) => c.c).join(''))?.[1]?.toLowerCase() ?? '';
      const number = /(^|\s)\d{1,3}\.$/.test(cur.map((c) => c.c).join('')); // "3. madde", a numbered item: goes with what follows
      if (SHORT.has(word) || [...word].length === 1 || number) continue;
    }
    for (let m = i + 1; m < j; m++) cur.push(flow[m] as Ch);
    i = j - 1;
    close();
  }
  close();
  return out;
}

/** Turkish or not, from the letters that only Turkish has and its commonest words. For choosing a voice. */
export function looksTurkish(text: string): boolean {
  const t = text.slice(0, 4000).toLowerCase();
  const letters = (t.match(/[ğşı]/g) ?? []).length;
  const words = (t.match(/(^|[^\p{L}])(ve|bir|bu|için|ile|olarak|olan|de|da|ki|gibi|daha|çok)(?=[^\p{L}]|$)/gu) ?? []).length;
  return letters >= 3 || words >= 4;
}
