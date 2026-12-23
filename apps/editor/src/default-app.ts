/* The offer to make UstaPDF the default PDF program (desktop, installed copies), and the same from About. */
import { activeDoc, desktop } from './app';
import { mayAsk, shouldOffer, type DefaultStatus } from './default-ask';
import { t } from './i18n';
import { h, modal, toast } from './ui';

const NEVER = 'ustapdf.default.never', LAST = 'ustapdf.default.asked', LAUNCHES = 'ustapdf.launches';

export const defaultStatus = async (): Promise<DefaultStatus | undefined> => { try { return await desktop?.defaultStatus?.(); } catch { return undefined; } };

/** Do it (Linux) or lead the user to where it is done (Windows), and say honestly which happened. */
export async function makeDefault(): Promise<void> {
  try {
    const r = await desktop?.defaultMake?.();
    if (r?.done) toast(`✓ ${t.defaultDone}`, false, 7000);
    else if (r?.opened) toast(t.defaultSettingsHint, false, 15000);
    else toast(t.defaultFailed, true, 8000);
  } catch (e: any) { toast(`${t.defaultFailed} ${e?.message ?? ''}`.trim(), true, 8000); }
}

/** A line for the About window: the state, and a button when UstaPDF is not the default. */
export function defaultAppLine(): HTMLElement | '' {
  if (!desktop?.defaultStatus) return '';
  const line = h('p', { class: 'defaultapp' });
  void defaultStatus().then((st) => {
    if (!st?.supported) return line.remove();
    if (st.isDefault) return line.append(h('span', { class: 'muted' }, `✓ ${t.defaultIs}`));
    line.append(h('button', { onclick: () => { void makeDefault(); } }, t.defaultMake));
  });
  return line;
}

/** Called at start-up (desktop only). */
export function initDefaultApp() {
  if (!desktop?.defaultStatus) return;
  const launches = Number(localStorage.getItem(LAUNCHES) ?? 0) + 1;
  localStorage.setItem(LAUNCHES, String(launches));
  // late enough that a document opened with the program is on screen, and the update question has been asked
  setTimeout(async () => {
    const state = () => ({ launches, never: localStorage.getItem(NEVER) === '1', lastAsked: Number(localStorage.getItem(LAST) ?? 0), now: Date.now(), docOpen: !!activeDoc(), windowOpen: !!document.querySelector('.modal-bg') });
    if (!mayAsk(state())) return;
    const st = await defaultStatus();
    if (!shouldOffer(st) || !mayAsk(state())) return;
    localStorage.setItem(LAST, String(Date.now()));
    void modal(t.defaultTitle, h('p', { style: { maxWidth: '440px' } }, st!.how === 'settings' ? t.defaultAskSettings : t.defaultAsk), [
      { label: t.defaultNever, onClick: () => { localStorage.setItem(NEVER, '1'); } },
      { label: t.notNow },
      { label: t.defaultYes, primary: true, onClick: () => { void makeDefault(); } },
    ]);
  }, 6000);
}
