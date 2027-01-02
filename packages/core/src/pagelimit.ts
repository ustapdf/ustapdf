import { PdfToolError } from './util.js';

/** How long reading or drawing one page may take, in milliseconds. */
export const PAGE_MS = 60_000;

/**
 * A page can be made to take for ever: a few kilobytes unpack to millions of drawing commands, or to commands each
 * slower than the one before. Work on a page therefore gets a limited time; when it is over, `stop` ends whatever
 * is working (nothing less helps, as such work does not listen). The page is remembered and refused at once from then on,
 * and the other pages of a document that had such a page get less time, so that a file full of them ends soon too.
 */
export class PageLimit {
  private docs = new WeakMap<object, { slow: Map<number, number>; turn: Promise<unknown> }>();
  private turn: Promise<unknown> = Promise.resolve();
  /**
   * ready: the worker has started (the start is not counted).
   * together: all documents share one worker, so their pages wait for each other (and the waiting is not counted).
   */
  constructor(private stop: (doc: object) => void, private ms = PAGE_MS, private o: { ready?: () => Promise<unknown>; together?: boolean } = {}) {}

  /** page 0: the document as a whole. within: a look that is not worth more time than this; the page is not remembered for it */
  run<T>(key: object, page: number, work: () => Promise<T>, within = Infinity): Promise<T> {
    let d = this.docs.get(key);
    if (!d) this.docs.set(key, d = { slow: new Map(), turn: Promise.resolve() });
    const doc = d;
    const mine = (this.o.together ? this.turn : doc.turn).then(() => this.timed(key, doc.slow, page, work, within));
    const done = mine.then(() => {}, () => {});
    if (this.o.together) this.turn = done; else doc.turn = done;
    return mine;
  }

  private async timed<T>(key: object, slow: Map<number, number>, page: number, work: () => Promise<T>, within: number): Promise<T> {
    const before = slow.get(page);
    if (before) throw tooSlow(page, before);
    await this.o.ready?.();
    const full = slow.size ? Math.max(this.ms / 12, this.ms / 2 ** slow.size) : this.ms, ms = Math.min(full, within);
    let timer: any;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (ms === full) slow.set(page, ms);
        reject(tooSlow(page, ms));
        this.stop(key);
      }, ms);
    });
    try { return await Promise.race([work(), late]); } finally { clearTimeout(timer); }
  }
}

/** The message about a page that was given up. */
export function tooSlow(page: number, ms: number): PdfToolError {
  return new PdfToolError(`${page ? `Page ${page}` : 'The document'} takes too long to read: stopped after ${Math.round(ms / 100) / 10} s`, {
    why: 'it holds an enormous number of drawing commands; files made to keep a program busy look like this',
    code: 'slow',
    next: page ? 'leave this page out (give the others in pages), or delete it with delete_pages' : 'this file cannot be worked with',
  });
}
