/*
 * UI translations (#31). Each language is one JSON file in ./locales (see docs/TRANSLATING.md):
 *   meta: { name, dir }   name in its own language; "rtl" for right-to-left scripts
 *   ui:   strings by key  English (en.json) is the reference; a missing key falls back to English
 *   categories, tools:    tool category and tool titles (English titles come from the registry)
 *   toolDescriptions:     tool descriptions by tool name (shown as tooltips and in tool dialogs)
 *   params:               parameter descriptions, keyed by the registry's English text
 *   paramNames:           labels for tool form fields, by parameter name ("pages": "Sayfalar")
 * A new file here shows up in the language menu without code changes.
 */
import en from './locales/en.json';

type Dict = typeof en.ui;
interface Locale { meta: { name: string; dir?: 'ltr' | 'rtl' }; ui: Partial<Dict>; categories?: Record<string, string>; tools?: Record<string, string>; toolDescriptions?: Record<string, string>; params?: Record<string, string>; paramNames?: Record<string, string> }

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

/** A tool's description in the UI language (the registry's English text is the fallback). */
export function toolDescription(name: string, fallback: string) {
  return L.toolDescriptions?.[name] ?? fallback;
}

/** A tool parameter's description in the UI language, looked up by its English text. */
export function paramDescription(english: string | undefined) {
  return english === undefined ? undefined : L.params?.[english] ?? english;
}

/** The label of a tool form field: the parameter name, translated when the language has it. */
export function paramLabel(name: string) {
  return L.paramNames?.[name] ?? name;
}
