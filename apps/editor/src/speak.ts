/*
 * Reading aloud. The voices are the computer's own (Windows, macOS, Linux speech): a voice that would send the
 * text to a server is never used, so nothing leaves the computer. The sentence being read is marked on the page.
 */
import { app, activeDoc } from './app';
import { engine } from './host';
import { t } from './i18n';
import { h, toast } from './ui';
import { speakMark } from './viewer';
import { looksTurkish, sentencesOf, type Spoken } from './speak-text';

const synth: SpeechSynthesis | undefined = typeof speechSynthesis === 'undefined' ? undefined : speechSynthesis;
const KEY = { voice: 'ustapdf.speakVoice', rate: 'ustapdf.speakRate', volume: 'ustapdf.speakVolume' };

interface Run { doc: string; page: number; list: Spoken[]; i: number; paused: boolean; bar: HTMLElement; told?: boolean; empty: number }
let run: Run | undefined;
let turn = 0; // a new number for every sentence started: what an old sentence reports when it ends is not acted on

export const canRead = (): boolean => !!synth;
export const reading = (): boolean => !!run;

/** The voices installed on this computer. Chrome also lists voices of its maker's servers; they are left out. */
async function voices(): Promise<SpeechSynthesisVoice[]> {
  if (!synth) return [];
  let v = synth.getVoices();
  if (!v.length) {
    await new Promise<void>((done) => { synth.addEventListener('voiceschanged', () => done(), { once: true }); setTimeout(done, 1500); });
    v = synth.getVoices();
  }
  return v.filter((x) => x.localService);
}

function pick(all: SpeechSynthesisVoice[], text: string): { voice: SpeechSynthesisVoice; fits: boolean } {
  const chosen = all.find((v) => v.voiceURI === localStorage.getItem(KEY.voice));
  if (chosen) return { voice: chosen, fits: true };
  const want = looksTurkish(text) ? 'tr' : (navigator.language || 'en').toLowerCase().startsWith('tr') ? 'en' : (navigator.language || 'en').slice(0, 2).toLowerCase();
  const of = (l: string) => all.find((v) => v.lang.toLowerCase().startsWith(l) && v.default) ?? all.find((v) => v.lang.toLowerCase().startsWith(l));
  const fit = of(want);
  return { voice: fit ?? of('en') ?? all.find((v) => v.default) ?? all[0], fits: !!fit };
}

async function pageSentences(page: number): Promise<Spoken[]> {
  const d = activeDoc();
  if (!d) return [];
  return sentencesOf(await engine.pageText(d.bytes, page));
}

export function stopReading() {
  if (!run) return;
  turn++;
  synth?.cancel();
  run.bar.remove();
  run = undefined;
  speakMark(0, []);
  app.viewChanged();
}

export async function toggleReading() {
  if (run) return stopReading();
  const d = activeDoc();
  if (!d || !synth) return;
  const all = await voices();
  if (!all.length) { toast(t.readNoVoice, true, 7000); return; }
  const rate = h('select', { title: t.readSpeed, onchange: () => { localStorage.setItem(KEY.rate, rate.value); again(); } },
    ...[0.75, 1, 1.25, 1.5, 2].map((r) => h('option', { value: String(r), selected: (localStorage.getItem(KEY.rate) ?? '1') === String(r) }, `${r}×`))) as HTMLSelectElement;
  const voice = h('select', { title: t.readVoice, onchange: () => { if (voice.value) localStorage.setItem(KEY.voice, voice.value); else localStorage.removeItem(KEY.voice); again(); } },
    h('option', { value: '' }, t.readAuto),
    ...all.map((v) => h('option', { value: v.voiceURI, selected: localStorage.getItem(KEY.voice) === v.voiceURI }, `${v.name.replace(/^Microsoft | Desktop$/g, '')} (${v.lang})`))) as HTMLSelectElement;
  const pause = h('button', { title: t.readPause, onclick: () => {
    if (!run) return;
    run.paused = !run.paused;
    if (run.paused) synth.pause(); else synth.resume();
    pause.textContent = run.paused ? '▶' : '⏸';
    pause.title = run.paused ? t.readResume : t.readPause;
  } }, '⏸') as HTMLButtonElement;
  const step = (by: number) => { if (!run) return; run.i = Math.max(0, run.i + by); again(); };
  const bar = h('div', { class: 'readbar', role: 'toolbar', 'aria-label': t.readAloud, title: t.readTip },
    h('button', { title: t.readBack, onclick: () => step(-1) }, '⏮'), pause, h('button', { title: t.readNext, onclick: () => step(1) }, '⏭'),
    h('button', { title: t.readStop, onclick: stopReading }, '⏹'), rate, voice);
  document.body.append(bar);
  run = { doc: d.id, page: app.page, list: await pageSentences(app.page), i: 0, paused: false, bar, empty: 0 };
  app.viewChanged();
  void next(all);

  /** say the current sentence again with the new speed or voice */
  function again() {
    if (!run) return;
    turn++;
    synth!.cancel();
    if (run.paused) { run.paused = false; pause.textContent = '⏸'; }
    void next(all);
  }
}

async function next(all: SpeechSynthesisVoice[]) {
  const r = run, d = activeDoc();
  if (!r || !synth) return;
  if (!d || d.id !== r.doc) return stopReading(); // another document was brought to the front, or this one closed
  while (r.i >= r.list.length) {
    if (!r.list.length && ++r.empty === 1) toast(t.readNoText, false, 6000);
    if (r.page >= d.pageCount) { stopReading(); return; }
    r.page++;
    r.list = await pageSentences(r.page);
    r.i = 0;
    if (run !== r) return;
  }
  const s = r.list[r.i];
  const { voice, fits } = pick(all, r.list.map((x) => x.text).join(' '));
  if (!fits && !r.told) { r.told = true; toast(t.readOtherVoice.replace('{voice}', `${voice.name} (${voice.lang})`), false, 9000); }
  speakMark(r.page, s.rects);
  const u = new SpeechSynthesisUtterance(s.text);
  u.voice = voice;
  u.lang = voice.lang;
  u.rate = Number(localStorage.getItem(KEY.rate) ?? '1') || 1;
  u.volume = Math.min(1, Math.max(0, Number(localStorage.getItem(KEY.volume) ?? '1')));
  const mine = ++turn;
  u.onend = () => { if (run === r && turn === mine) { r.i++; void next(all); } };
  u.onerror = (e) => { if (run === r && turn === mine && e.error !== 'interrupted' && e.error !== 'canceled') { toast(`${t.readAloud}: ${e.error}`, true); stopReading(); } };
  synth.speak(u);
}

// closing the window must not leave the computer talking
if (typeof window !== 'undefined') window.addEventListener('beforeunload', () => synth?.cancel());
