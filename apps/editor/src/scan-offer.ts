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

/** What text recognition did, from its report: pages read, words made, pages left because they have text already, and pages whose writing it could not read. */
export function ocrOutcome(pages: { page?: number; words: number; skipped?: string; unread?: boolean; asImage?: number }[] | undefined): { read: number; words: number; /** left in the picture, but found by a search */ hidden: number; hadText: number; unread: number[] } {
  const v = pages ?? [];
  return { read: v.filter((p) => !p.skipped).length, words: v.reduce((n, p) => n + (p.words || 0), 0), hidden: v.reduce((n, p) => n + (p.asImage || 0), 0), hadText: v.filter((p) => p.skipped && !p.unread).length, unread: v.filter((p) => p.unread).map((p) => p.page ?? 0) };
}

/**
 * The languages to choose from when a page is not Turkish or English: the recogniser's code, and the code its name is
 * found by. It is read alone: the question comes only where nothing on the page was Turkish or English.
 */
const SCAN_LANGS: [string, string][] = [['ara', 'ar'], ['fas', 'fa'], ['rus', 'ru'], ['ell', 'el'], ['heb', 'he'], ['bul', 'bg'], ['ukr', 'uk'], ['aze', 'az'], ['kat', 'ka'], ['hye', 'hy'], ['deu', 'de'], ['fra', 'fr'], ['spa', 'es'], ['ita', 'it'], ['chi_sim', 'zh'], ['jpn', 'ja'], ['kor', 'ko'], ['hin', 'hi']];
export function scanLanguages(ui: string): { code: string; name: string }[] {
  const names = new Intl.DisplayNames([ui], { type: 'language' }), up = (s: string) => s.charAt(0).toLocaleUpperCase(ui) + s.slice(1);
  return SCAN_LANGS.map(([code, tag]) => ({ code, name: up(names.of(tag) ?? tag) }));
}
