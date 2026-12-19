/*
 * UI translations (#31). Each language is one JSON file in ./locales (see docs/TRANSLATING.md):
 *   meta: { name, dir }   name in its own language; "rtl" for right-to-left scripts
 *   ui:   strings by key  English (en.json) is the reference; a missing key falls back to English
 *   categories, tools:    tool category and tool titles (English titles come from the registry)
 * A new file here shows up in the language menu without code changes.
 */
import en from './locales/en.json';

type Dict = typeof en.ui;
interface Locale { meta: { name: string; dir?: 'ltr' | 'rtl' }; ui: Partial<Dict>; categories?: Record<string, string>; tools?: Record<string, string> }

const files = import.meta.glob<Locale>('./locales/*.json', { eager: true, import: 'default' });
export const languages: Record<string, Locale> = Object.fromEntries(Object.entries(files).map(([p, l]) => [p.replace(/^.*\/(.+)\.json$/, '$1'), l]));

function pick(): string {
  const saved = localStorage.getItem('ustapdf.lang');
  if (saved && languages[saved]) return saved;
  for (const want of navigator.languages ?? [navigator.language]) {
    const code = want.toLowerCase();
    if (languages[code]) return code;
    if (languages[code.split('-')[0]]) return code.split('-')[0];
  }
  return 'en';
}

/** Active language code ("tr", "en", "de"…). */
export const lang: string = pick();
const L = languages[lang] ?? (en as Locale);
export const t: Dict = { ...en.ui, ...L.ui };
export const categoryTitles: Record<string, string> = { ...en.categories, ...L.categories };
export const dir: 'ltr' | 'rtl' = L.meta.dir ?? 'ltr';

document.documentElement.lang = lang;
document.documentElement.dir = dir;

export function setLanguage(code: string) {
  localStorage.setItem('ustapdf.lang', code);
  location.reload();
}

export function toolTitle(name: string, fallback: string) {
  return L.tools?.[name] ?? fallback;
}
