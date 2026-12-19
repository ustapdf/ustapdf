# Translating UstaPDF

The editor's text lives in one JSON file per language in
[`apps/editor/src/locales`](../apps/editor/src/locales). English (`en.json`) is the reference.
Adding a language needs no code change: a new file appears in the language menu.

## Add a language

1. Copy `en.json` to `<code>.json`, using the language code browsers report (`de`, `az`, `ar`, `pt-br`…).
2. Set `meta.name` to the language's own name (`Deutsch`, `Azərbaycanca`, `العربية`).
   For right-to-left scripts set `"dir": "rtl"`.
3. Translate the values in `ui` and `categories`. Leave the keys as they are.
   Keep `{n}`-style placeholders exactly as they are.
4. Fill `tools` with tool titles (`"rotate_pages": "Seiten drehen"`). The names are in
   [docs/TOOLS.md](TOOLS.md); `tr.json` has the full list.
   Optionally fill `toolDescriptions` the same way (shown as tooltips and in tool dialogs), and
   `params` with parameter descriptions keyed by their English text, and `paramNames` with
   labels for tool form fields (`"pages": "Seiten"`). See `tr.json`.
5. Check the file: `npm run build -w @ustapdf/core && node scripts/i18n-check.mjs <code>`.
   It lists what is still missing and fails on unknown keys or wrong placeholders. CI runs it too.
6. Try it: `npm run dev`, then pick the language from the menu at the top right.

A partial translation is fine: anything missing is shown in English.

## Notes

- The language is chosen from the menu, else from the browser's languages, else English.
- Some newer dialogs still choose between Turkish and English in code (`lang === 'tr' ? … : …`)
  and show English in other languages. Moving them into `ui` is welcome: add the key to
  `en.json` and `tr.json`, then use `t.<key>`.
- Tool descriptions that the AI reads stay in English on purpose: models follow them best.
  `toolDescriptions`, `params` and `paramNames` only change what people see in the editor.
