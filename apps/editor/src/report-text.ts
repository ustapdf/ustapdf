/* What of an error message may stand in a problem report. No window needed, so it can be tested alone. */

/** A message without anything that could come from the user's documents or computer. */
export function withoutPrivate(message: string, names: string[] = []): string {
  // a long message is cut first; a quotation cut in two is left out as a whole
  const cut = message.length > 2000;
  let s = message.slice(0, 2000);
  for (const n of [...names].filter((x) => x.length > 2).sort((a, b) => b.length - a.length)) s = s.split(n).join('…');
  s = s
    .replace(/"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]|«[^»\n]*»|`[^`\n]*`|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu, '"…"')
    .replace(/\b(?:https?|file|blob):\/*[^\s)]+/gi, '…')
    .replace(/(?:[a-z]:[\\/]|\\\\|(?<![\p{L}\p{N}.])\/(?=[^\s/]+\/))[^\n:*?"<>|]*/giu, '…')
    .replace(/[^\s"…]+\.(?:pdf|docx?|xlsx?|pptx?|p12|pfx|png|jpe?g|tiff?|html?|md|csv|txt|zip|eml|msg)\b/gi, '…')
    .replace(/[^\s@<>]+@[^\s@<>]+/g, '…')
    .replace(/\d[\d .\-/]{4,}\d/g, '…')
    .replace(/"…"/g, '\u0001');
  if (cut) s = s.replace(/["“„«`][^]*$/, '…');
  return s.replace(/\u0001/g, '"…"').slice(0, 1200).trim();
}

/** The kind of system, nothing that tells one computer from another. */
export function systemName(ua: string): string {
  const m = /Android \d+/.exec(ua)?.[0] ?? /Windows NT [\d.]+|Mac OS X [\d_]+|CrOS|Linux/.exec(ua)?.[0] ?? '?';
  return `${m.replace('_', '.').replace('Windows NT 10.0', 'Windows 10/11')}${/Electron\//.test(ua) ? '' : ' (browser)'}`;
}
