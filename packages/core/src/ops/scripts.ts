/*
 * Show the JavaScript in a document (#19): every script with where it runs, so it can be inspected
 * before sanitize removes it. Read only.
 */
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { load, loadToRead } from './common.js';

export interface FoundScript {
  /** where it is attached, e.g. "document", "page 2", "field 'Toplam'" */
  location: string;
  /** when it runs, e.g. "named script 'init'", "when the document opens", "on keystroke" */
  trigger: string;
  /** JavaScript, or another risky action type (Launch, SubmitForm, ImportData, URI) */
  type: string;
  source: string;
}

const TRIGGERS: Record<string, string> = {
  // document (catalog /AA)
  WC: 'before the document closes', WS: 'before saving', DS: 'after saving', WP: 'before printing', DP: 'after printing',
  // page /AA
  O: 'when the page opens', C: 'when the page closes',
  // annotation / field /AA
  E: 'mouse enters', X: 'mouse leaves', D: 'mouse down', U: 'mouse up', Fo: 'on focus', Bl: 'on blur',
  PO: 'when its page opens', PC: 'when its page closes', PV: 'when its page becomes visible', PI: 'when its page is hidden',
  K: 'on keystroke', F: 'on format', V: 'on validate',
};

function text(o: unknown): string {
  if (o instanceof PDFString || o instanceof PDFHexString) return o.decodeText();
  if (o instanceof PDFRawStream) {
    const b = decodePDFRawStream(o).decode();
    // UTF-16BE with BOM, else PDFDocEncoding / Latin-1
    if (b[0] === 0xfe && b[1] === 0xff) { let s = ''; for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]); return s; }
    let s = ''; for (const c of b) s += String.fromCharCode(c); return s;
  }
  if (o instanceof PDFStream) return '(unreadable stream)';
  return '';
}

export async function findScripts(bytes: Uint8Array): Promise<FoundScript[]> {
  const doc = await loadToRead(bytes);
  const ctx = doc.context;
  const look = (o: unknown) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const out: FoundScript[] = [];
  const seen = new Set<unknown>();

  /** an action and its /Next chain */
  const action = (a: unknown, location: string, trigger: string) => {
    a = look(a);
    if (a instanceof PDFArray) { for (let i = 0; i < a.size(); i++) action(a.get(i), location, trigger); return; }
    if (!(a instanceof PDFDict) || seen.has(a)) return;
    seen.add(a);
    const s = a.get(PDFName.of('S'));
    const type = s instanceof PDFName ? s.decodeText() : '';
    if (type === 'JavaScript') out.push({ location, trigger, type, source: text(look(a.get(PDFName.of('JS')))) });
    else if (type === 'Launch') {
      const f = look(a.get(PDFName.of('F'))) ?? look(a.lookupMaybe(PDFName.of('Win'), PDFDict)?.get(PDFName.of('F')));
      out.push({ location, trigger, type, source: f instanceof PDFDict ? text(look(f.get(PDFName.of('UF')) ?? f.get(PDFName.of('F')))) : text(f) });
    } else if (type === 'SubmitForm' || type === 'ImportData') {
      const f = look(a.get(PDFName.of('F')));
      out.push({ location, trigger, type, source: f instanceof PDFDict ? text(look(f.get(PDFName.of('F')))) : text(f) });
    }
    action(a.get(PDFName.of('Next')), location, trigger);
  };
  const additional = (owner: PDFDict, location: string) => {
    const aa = owner.lookupMaybe(PDFName.of('AA'), PDFDict);
    if (!aa) return;
    for (const [k, v] of aa.entries()) action(v, location, TRIGGERS[k.decodeText()] ?? `on ${k.decodeText()}`);
  };

  const cat = doc.catalog;
  // named document scripts (name tree, possibly with kids)
  const tree = cat.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('JavaScript'), PDFDict);
  const walk = (node: PDFDict | undefined, depth = 0) => {
    if (!node || depth > 32) return;
    const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (names) for (let i = 0; i + 1 < names.size(); i += 2) action(names.get(i + 1), 'document', `named script '${text(look(names.get(i)))}' (runs when the document opens)`);
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) { const k = look(kids.get(i)); if (k instanceof PDFDict) walk(k, depth + 1); }
  };
  walk(tree);
  const open = look(cat.get(PDFName.of('OpenAction')));
  if (open instanceof PDFDict) action(open, 'document', 'when the document opens');
  additional(cat, 'document');

  const fieldName = (d: PDFDict) => {
    const parts: string[] = [];
    for (let n: PDFDict | undefined = d, i = 0; n && i < 32; n = n.lookupMaybe(PDFName.of('Parent'), PDFDict), i++) {
      const t = n.get(PDFName.of('T'));
      if (t) parts.unshift(text(look(t)));
    }
    return parts.join('.');
  };
  doc.getPages().forEach((p, i) => {
    const pageLoc = `page ${i + 1}`;
    additional(p.node, pageLoc);
    const annots = p.node.Annots();
    if (!annots) return;
    for (let k = 0; k < annots.size(); k++) {
      const a = look(annots.get(k));
      if (!(a instanceof PDFDict)) continue;
      const sub = a.get(PDFName.of('Subtype'));
      const name = sub instanceof PDFName && sub.decodeText() === 'Widget' ? fieldName(a) : '';
      const loc = name ? `${pageLoc}, field '${name}'` : `${pageLoc}, ${sub instanceof PDFName ? sub.decodeText() : 'annotation'}`;
      action(a.get(PDFName.of('A')), loc, 'when clicked');
      additional(a, loc);
      // field-level actions (keystroke, format, validate, calculate) sit on the parent field
      for (let n = a.lookupMaybe(PDFName.of('Parent'), PDFDict), d = 0; n && d < 32; n = n.lookupMaybe(PDFName.of('Parent'), PDFDict), d++) additional(n, `field '${fieldName(n)}'`);
    }
  });
  // calculation order: fields whose /AA /C runs on any change
  const acro = cat.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const fields = acro?.lookupMaybe(PDFName.of('Fields'), PDFArray);
  const visit = (f: unknown, d: number) => {
    f = look(f);
    if (!(f instanceof PDFDict) || d > 32) return;
    additional(f, `field '${fieldName(f)}'`);
    const kids = f.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) visit(kids.get(i), d + 1);
  };
  if (fields) for (let i = 0; i < fields.size(); i++) visit(fields.get(i), 0);
  return out;
}
