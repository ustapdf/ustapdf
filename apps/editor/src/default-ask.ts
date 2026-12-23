/*
 * When to offer to make UstaPDF the default PDF program: once, quietly, and not again for a long
 * time after "not now"; never after "do not ask". Kept apart from the window so that it can be tested.
 */
export interface AskState { launches: number; never: boolean; lastAsked: number; now: number; docOpen: boolean; windowOpen: boolean }
export interface DefaultStatus { kind: string; supported: boolean; isDefault: boolean | null; how: 'settings' | 'direct' }

export const ASK_AGAIN_AFTER = 30 * 24 * 3600e3;

/** Before the system is asked anything: is this a moment to offer at all? */
export function mayAsk(s: AskState): boolean {
  if (s.never) return false;
  // the first start belongs to the program itself; the question comes from the second on
  if (s.launches < 2) return false;
  // someone who opened a document, or is in the middle of a window, is busy with it
  if (s.docOpen || s.windowOpen) return false;
  return !s.lastAsked || s.now - s.lastAsked >= ASK_AGAIN_AFTER;
}

/** After the system answered: only when it is known that another program is the default. */
export const shouldOffer = (st: DefaultStatus | undefined) => !!st && st.supported && st.isDefault === false;
