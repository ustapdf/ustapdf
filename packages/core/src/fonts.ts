import { PDFDocument, PDFFont, StandardFonts } from '@cantoo/pdf-lib';
import fontkit from '@cantoo/fontkit';

export type UnicodeFontKey = 'regular' | 'bold' | 'italic' | 'boldItalic';
/** Which bundled Unicode family: Noto Sans (default), Noto Serif, Noto Sans Mono. */
export type UnicodeStyle = 'sans' | 'serif' | 'mono';

/**
 * Supplies bytes of the bundled Unicode font (Noto Sans, SIL OFL 1.1) or of a user font.
 * Node reads it from node_modules; the browser fetches it from the bundled asset URL.
 */
export interface FontProvider {
  /** style 'serif' / 'mono' may be missing in a host: it then returns the sans font */
  unicode(key: UnicodeFontKey, style?: UnicodeStyle): Promise<Uint8Array>;
  /** Optional: load a font file by path/name (TTF/OTF) supplied by the host environment. */
  file?(pathOrName: string): Promise<Uint8Array>;
  /** Optional: freely redistributable substitutes for the standard 14 fonts (pdf.js standard_fonts: Liberation*.ttf, Foxit*.pfb) */
  standard?(file: string): Promise<Uint8Array>;
  /** host setting: never use the non-embedded standard 14 fonts for new text */
  alwaysEmbed?: boolean;
}

export interface FontSpec {
  /** "Helvetica" | "Times" | "Courier" | "Noto Sans" | path to a .ttf/.otf (when the host supports files) */
  family?: string;
  bold?: boolean;
  italic?: boolean;
  /** never use the non-embedded standard 14 fonts: always embed (a subset of) a font file */
  embed?: boolean;
}

const STANDARD: Record<string, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

const cache = new WeakMap<PDFDocument, Map<string, PDFFont>>();

function variantIndex(spec: FontSpec): number {
  return (spec.bold ? 1 : 0) + (spec.italic ? 2 : 0);
}

const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

/** True when every character exists in WinAnsiEncoding (what the standard 14 fonts can show). */
export function isWinAnsi(text: string): boolean {
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13) continue;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) continue;
    if (CP1252_EXTRA.has(ch)) continue;
    return false;
  }
  return true;
}

function canEncode(font: PDFFont, text: string): boolean {
  if (!isWinAnsi(text)) return false;
  try {
    font.encodeText(text.replace(/[\r\n\t]/g, ' '));
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick a font able to draw `text`. Standard 14 fonts are used when they can encode every
 * character (smaller output); otherwise the embedded, subsetted Unicode font is used, so
 * Turkish, Greek, Cyrillic, etc. always work.
 */
export async function resolveFont(doc: PDFDocument, fonts: FontProvider, spec: FontSpec = {}, text = ''): Promise<PDFFont> {
  let map = cache.get(doc);
  if (!map) cache.set(doc, (map = new Map()));
  const family = (spec.family ?? 'Helvetica').trim();
  const fam = family.toLowerCase().replace(/[\s-]+(roman|regular)$/, '');
  const vi = variantIndex(spec);

  const get = async (key: string, make: () => Promise<PDFFont>) => {
    let f = map!.get(key);
    if (!f) {
      f = await make();
      map!.set(key, f);
    }
    return f;
  };

  if (STANDARD[fam]) {
    if (!spec.embed && !fonts.alwaysEmbed) {
      const std = await get(`std:${fam}:${vi}`, () => doc.embedFont(STANDARD[fam][vi]));
      if (canEncode(std, text)) return std;
    }
  } else if (fonts.file && /\.(ttf|otf|ttc)$/i.test(family)) {
    doc.registerFontkit(fontkit as any);
    const bytes = await fonts.file(family);
    return get(`file:${family}`, () => doc.embedFont(bytes, { subset: true }));
  }
  doc.registerFontkit(fontkit as any);
  const key: UnicodeFontKey = (['regular', 'bold', 'italic', 'boldItalic'] as const)[vi];
  const style = unicodeStyle(fam);
  return get(`uni:${style}:${key}`, async () => doc.embedFont(await fonts.unicode(key, style), { subset: true }));
}

/** Bundled family closest to a requested one: serif for Times-like, mono for Courier-like. */
export function unicodeStyle(family: string): UnicodeStyle {
  const f = family.toLowerCase();
  if (/sans/.test(f) && !/mono/.test(f)) return 'sans';
  if (/times|serif|georgia|garamond|cambria|minion|antiqua|palatino|roman/.test(f)) return 'serif';
  if (/courier|mono|consol|menlo|lucida ?console/.test(f)) return 'mono';
  return 'sans';
}

/** Greedy word wrap using real glyph widths. Explicit newlines are kept. */
export function wrapText(text: string, font: PDFFont, size: number, maxWidth?: number): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!maxWidth) {
      lines.push(para);
      continue;
    }
    const words = para.split(/(\s+)/);
    let line = '';
    for (const w of words) {
      const candidate = line + w;
      if (line && font.widthOfTextAtSize(candidate.trimEnd(), size) > maxWidth) {
        lines.push(line.trimEnd());
        line = w.trimStart();
        // hard-break a single word wider than the box
        while (line && font.widthOfTextAtSize(line, size) > maxWidth) {
          let cut = line.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut--;
          lines.push(line.slice(0, cut));
          line = line.slice(cut);
        }
      } else {
        line = candidate;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
