/*
 * When the editor offers to read a scanned document, and what it says afterwards. Kept apart from the
 * windows so that it can be tested: an offer made for a document that already has its text ends in
 * "no readable text was found", which is false.
 */

/** What open_pdf says about pages that are only a picture. */
export interface Scanned { pages: number[]; checked: number; total: number }

/** How to offer: not at all, as a note (one picture page in a long document), or as a question. */
export function scanOffer(s: Scanned | undefined): { kind: 'none' } | { kind: 'note' | 'ask'; some: boolean } {
  // no scanned pages were found: there is nothing to read, and nothing to offer
  if (!s || !s.pages.length) return { kind: 'none' };
  const some = s.pages.length < s.total;
  // one picture page in a long document is more often a cover or a figure than a scan: say it, do not interrupt
  return { kind: some && s.pages.length === 1 && s.total > 3 ? 'note' : 'ask', some };
}

/** What text recognition did, from its report: pages read, words made, and pages left because they have text already. */
export function ocrOutcome(pages: { words: number; skipped?: string }[] | undefined): { read: number; words: number; hadText: number } {
  const v = pages ?? [];
  return { read: v.filter((p) => !p.skipped).length, words: v.reduce((n, p) => n + (p.words || 0), 0), hadText: v.filter((p) => p.skipped).length };
}
