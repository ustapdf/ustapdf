/* Editing a line of page text in place: which part changed, and how a format choice turns into replace_text steps. No DOM here. */
export interface TextFormat { font?: string; bold?: boolean; italic?: boolean; size?: number; color?: string; align?: 'left' | 'center' | 'right' }
export interface EditLine { text: string; rect: { x: number; y: number; width: number; height: number } }
export const FONT_CHOICES = ['Helvetica', 'Times', 'Courier', 'Noto Sans'] as const;

/** Only what the user chose: what is left out stays as the page has it. */
export function formatArgs(f: TextFormat): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.font) out.font = f.font;
  if (f.bold !== undefined) out.bold = f.bold;
  if (f.italic !== undefined) out.italic = f.italic;
  if (f.size && f.size >= 2 && f.size <= 400) out.size = f.size;
  if (f.color && /^#[0-9a-f]{6}$/i.test(f.color)) out.color = f.color;
  if (f.align && f.align !== 'left') out.align = f.align;
  return out;
}

/** B and I go round: as the page has it → on → off. */
export const nextTri = (v: boolean | undefined): boolean | undefined => (v === undefined ? true : v ? false : undefined);

/** The smallest whole-word part of a line that changed, so the rest of the line is left untouched. */
export function changedPart(old: string, nw: string): { find: string; replace: string } {
  const whole = { find: old, replace: nw };
  let p = 0;
  while (p < old.length && p < nw.length && old[p] === nw[p]) p++;
  let s = 0;
  while (s < old.length - p && s < nw.length - p && old[old.length - 1 - s] === nw[nw.length - 1 - s]) s++;
  let a = p;
  while (a > 0 && !/\s/.test(old[a - 1])) a--;
  let b = old.length - s;
  while (b < old.length && !/\s/.test(old[b])) b++;
  // keep the cut on whole words in the new text too
  const nb = nw.length - (old.length - b);
  if (nb < a) return whole;
  let find = old.slice(a, b), replace = nw.slice(a, nb);
  const lead = /^\s*/.exec(find)![0], trail = /\s*$/.exec(find)![0];
  if (!replace.startsWith(lead) || !replace.endsWith(trail)) return whole;
  find = find.trim();
  replace = replace.slice(lead.length, replace.length - trail.length);
  if (!find) return whole;
  // a short part that repeats on the line could hit the wrong copy
  const fold = (t: string) => t.toLocaleLowerCase('tr');
  if (fold(old).split(fold(find)).length > 2) return whole;
  return { find, replace };
}

/**
 * The replace_text steps for the edited lines. Without a format only the changed words of changed lines are
 * replaced; with one, every line is written again whole in that format (an emptied line is just removed).
 */
export function editSteps(lines: EditLine[], typed: string, page: number, f: TextFormat = {}): { tool: 'replace_text'; args: Record<string, unknown> }[] {
  const next = typed.split('\n').map((s) => s.replace(/\s+/g, ' ').trim());
  // as many new lines as old ones: extra lines join the last one, missing ones empty theirs
  if (next.length > lines.length) next.splice(lines.length - 1, next.length, next.slice(lines.length - 1).filter(Boolean).join(' '));
  const fmt = formatArgs(f), formatted = Object.keys(fmt).length > 0;
  return lines.flatMap((l, i) => {
    const nw = next[i] ?? '';
    if (nw === l.text && !formatted) return [];
    if (!l.text) return [];
    const { find, replace } = formatted ? { find: l.text, replace: nw } : changedPart(l.text, nw);
    const pad = Math.max(2, l.rect.height * 0.3);
    return [{ tool: 'replace_text' as const, args: { find, replace, pages: String(page), limit: 1, area: { x: l.rect.x - pad, y: l.rect.y - pad, width: l.rect.width + pad * 2, height: l.rect.height + pad * 2 }, ...(formatted && nw ? fmt : {}) } }];
  });
}
