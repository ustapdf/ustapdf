/*
 * The JavaScript in a document (#19): every script with where it runs, so it can be inspected
 * (show_javascript) and removed (sanitize). Both go through scriptSites below, the one walk that
 * knows where scripts live: what the one lists, the other removes.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFObject, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { loadToRead } from './common.js';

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

/** So much of one script is shown; a few kilobytes can unpack to hundreds of megabytes of blanks. */
const MAX_SOURCE = 1_000_000;

function text(o: unknown): string {
  if (o instanceof PDFString || o instanceof PDFHexString) return o.decodeText();
  if (o instanceof PDFRawStream) {
    const all = decodePDFRawStream(o).decode(), b = all.length > MAX_SOURCE ? all.subarray(0, MAX_SOURCE) : all;
    const rest = b === all ? '' : `\n… (${all.length} bytes in all; the first ${MAX_SOURCE} are shown)`;
    // UTF-16BE with BOM, else PDFDocEncoding / Latin-1
    if (b[0] === 0xfe && b[1] === 0xff) { let s = ''; for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]); return s + rest; }
    let s = ''; for (const c of b) s += String.fromCharCode(c); return s + rest;
  }
  if (o instanceof PDFStream) return '(unreadable stream)';
  return '';
}

/** Action types that run code, start a program or send / load data. */
const RISKY = new Set(['JavaScript', 'Launch', 'SubmitForm', 'ImportData']);
/** Longest /Next chain that is followed; what lies deeper counts as a script and is cut off. */
const MAX_CHAIN = 500;
const N = (k: string) => PDFName.of(k);

/** One place where scripts or risky actions hang, and how to take them out. */
export interface ScriptSite {
  /** what sanitize reports as removed */
  labels: string[];
  /** the scripts and risky actions here (each action is listed once, where it is first met) */
  found: FoundScript[];
  /** take them out of the document; actions that only navigate (GoTo, URI) in the same chain stay */
  remove(): void;
}

/**
 * Every place in the document that holds a script or a risky action: named scripts, the open action,
 * additional actions (/AA) of the document, pages, annotations, form fields at every level and
 * bookmarks, the click actions (/A) of annotations and bookmarks with their /Next chains (one action
 * or an array, nested to any depth), and the start-up scripts of 3D models. Additional actions and the
 * open action run by themselves, so they are sites whatever they hold.
 */
export function scriptSites(doc: PDFDocument): ScriptSite[] {
  const ctx = doc.context;
  const look = (o: unknown) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const dict = (o: unknown) => { const d = look(o); return d instanceof PDFDict ? d : undefined; };
  const sites: ScriptSite[] = [];
  const reported = new Set<unknown>();

  const typeOf = (a: PDFDict) => {
    const s = look(a.get(N('S')));
    const t = s instanceof PDFName ? s.decodeText() : '';
    return RISKY.has(t) ? t : a.has(N('JS')) ? 'JavaScript' : '';
  };
  const sourceOf = (a: PDFDict, type: string) => {
    if (type === 'JavaScript') return text(look(a.get(N('JS'))));
    if (type === 'Launch') {
      const f = look(a.get(N('F'))) ?? look(dict(a.get(N('Win')))?.get(N('F')));
      return f instanceof PDFDict ? text(look(f.get(N('UF')) ?? f.get(N('F')))) : text(f);
    }
    const f = look(a.get(N('F')));
    return f instanceof PDFDict ? text(look(f.get(N('F')))) : text(f);
  };

  /** an action and its /Next chain: lists what is risky in it, returns the risky types met */
  const scan = (v: unknown, location: string, trigger: string, found: FoundScript[], types = new Set<string>(), seen = new Set<unknown>(), depth = 0): Set<string> => {
    const a = look(v);
    if (depth > MAX_CHAIN) { if (a instanceof PDFDict || a instanceof PDFArray) types.add('JavaScript'); return types; }
    if (a instanceof PDFArray) {
      if (seen.has(a)) return types;
      seen.add(a);
      for (let i = 0; i < a.size(); i++) scan(a.get(i), location, trigger, found, types, seen, depth + 1);
      return types;
    }
    if (!(a instanceof PDFDict) || seen.has(a)) return types;
    seen.add(a);
    const type = typeOf(a);
    if (type) {
      types.add(type);
      if (!reported.has(a)) { reported.add(a); found.push({ location, trigger, type, source: sourceOf(a, type) }); }
    }
    return scan(a.get(N('Next')), location, trigger, found, types, seen, depth + 1);
  };

  /** the action (or array of actions) without its risky members; undefined when nothing is left of it */
  const prune = (v: PDFObject | undefined, seen = new Set<unknown>(), depth = 0): PDFObject | undefined => {
    const a = look(v);
    if (depth > MAX_CHAIN) return undefined;
    if (a instanceof PDFArray) {
      if (seen.has(a)) return v;
      seen.add(a);
      const kept: PDFObject[] = [];
      for (const el of a.asArray()) { const k = prune(el, seen, depth + 1); if (k) kept.push(k); }
      while (a.size()) a.remove(a.size() - 1);
      for (const k of kept) a.push(k);
      return kept.length ? v : undefined;
    }
    if (!(a instanceof PDFDict)) return undefined; // not an action
    const risky = !!typeOf(a);
    if (seen.has(a)) return risky ? undefined : v;
    seen.add(a);
    const next = a.has(N('Next')) ? prune(a.get(N('Next')), seen, depth + 1) : undefined;
    if (risky) return next; // taken out of the chain; what followed it moves up
    if (next) a.set(N('Next'), next); else a.delete(N('Next'));
    return v;
  };

  /** /A: the action run by a click */
  const clicked = (owner: PDFDict, location: string) => {
    const key = N('A');
    if (!owner.has(key)) return;
    const found: FoundScript[] = [];
    const types = scan(owner.get(key), location, 'when clicked', found);
    if (!types.size) return;
    sites.push({ labels: [...types].map((t) => `action:${t}`), found, remove: () => { const k = prune(owner.get(key)); if (k) owner.set(key, k); else owner.delete(key); } });
  };
  /** /AA: actions run by events */
  const additional = (owner: PDFDict, location: string, label: string) => {
    const key = N('AA');
    if (!owner.has(key)) return;
    const found: FoundScript[] = [];
    const aa = dict(owner.get(key));
    if (aa) for (const [k, v] of aa.entries()) scan(v, location, (k.decodeText() === 'C' && location.startsWith('field') ? 'on calculate' : TRIGGERS[k.decodeText()]) ?? `on ${k.decodeText()}`, found);
    sites.push({ labels: [label], found, remove: () => { owner.delete(key); } });
  };
  const holders = new Set<PDFDict>();
  const holder = (d: PDFDict, location: string, label: string) => {
    if (holders.has(d)) return;
    holders.add(d);
    clicked(d, location);
    additional(d, location, label);
  };

  const cat = doc.catalog;
  // named document scripts (name tree, possibly with kids)
  const names = dict(cat.get(N('Names')));
  if (names?.has(N('JavaScript'))) {
    const found: FoundScript[] = [];
    const seen = new Set<unknown>();
    const walk = (node: PDFDict | undefined, depth = 0) => {
      if (!node || depth > 32 || seen.has(node)) return;
      seen.add(node);
      const list = look(node.get(N('Names')));
      if (list instanceof PDFArray) for (let i = 0; i + 1 < list.size(); i += 2) scan(list.get(i + 1), 'document', `named script '${text(look(list.get(i)))}' (runs when the document opens)`, found);
      const kids = look(node.get(N('Kids')));
      if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) walk(dict(kids.get(i)), depth + 1);
    };
    walk(dict(names.get(N('JavaScript'))));
    sites.push({ labels: ['javascript'], found, remove: () => { names.delete(N('JavaScript')); } });
  }
  if (cat.has(N('OpenAction'))) {
    const found: FoundScript[] = [];
    scan(cat.get(N('OpenAction')), 'document', 'when the document opens', found);
    sites.push({ labels: ['openAction'], found, remove: () => { cat.delete(N('OpenAction')); } });
  }
  additional(cat, 'document', 'documentActions');

  const fieldName = (d: PDFDict) => {
    const parts: string[] = [];
    for (let n: PDFDict | undefined = d, i = 0; n && i < 32; n = dict(n.get(N('Parent'))), i++) {
      const t = n.get(N('T'));
      if (t) parts.unshift(text(look(t)));
    }
    return parts.join('.');
  };
  doc.getPages().forEach((p, i) => {
    const pageLoc = `page ${i + 1}`;
    additional(p.node, pageLoc, 'pageActions');
    const annots = look(p.node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) return;
    for (let k = 0; k < annots.size(); k++) {
      const a = look(annots.get(k));
      if (!(a instanceof PDFDict)) continue;
      const sub = look(a.get(N('Subtype')));
      const kind = sub instanceof PDFName ? sub.decodeText() : 'annotation';
      const name = kind === 'Widget' ? fieldName(a) : '';
      const loc = name ? `${pageLoc}, field '${name}'` : `${pageLoc}, ${kind}`;
      holder(a, loc, 'annotActions');
      // field-level actions (keystroke, format, validate, calculate) sit on the parent field
      for (let n = dict(a.get(N('Parent'))), d = 0; n && d < 32; n = dict(n.get(N('Parent'))), d++) holder(n, `field '${fieldName(n)}'`, 'fieldActions');
      // a 3D model: the script run when it is shown, kept in the model's stream (directly or through a reference dictionary)
      let dd = look(a.get(N('3DD')));
      if (dd instanceof PDFDict) dd = look(dd.get(N('3DD')));
      const model = dd instanceof PDFStream ? dd.dict : undefined;
      if (model?.has(N('OnInstantiate')) && !holders.has(model)) {
        holders.add(model);
        sites.push({ labels: ['3dScript'], found: [{ location: loc, trigger: 'when the 3D model is shown', type: 'JavaScript', source: text(look(model.get(N('OnInstantiate')))) }], remove: () => { model.delete(N('OnInstantiate')); } });
      }
    }
  });
  // every form field, also those with no widget on a page: parents, and fields whose /AA /C runs on any change
  const fields = look(dict(cat.get(N('AcroForm')))?.get(N('Fields')));
  const seenFields = new Set<PDFDict>();
  const visit = (f: unknown, d: number) => {
    const fd = dict(f);
    if (!fd || d > 32 || seenFields.has(fd)) return;
    seenFields.add(fd);
    holder(fd, `field '${fieldName(fd)}'`, 'fieldActions');
    const kids = look(fd.get(N('Kids')));
    if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) visit(kids.get(i), d + 1);
  };
  if (fields instanceof PDFArray) for (let i = 0; i < fields.size(); i++) visit(fields.get(i), 0);
  // bookmarks: a click can run an action as well as go to a page
  const seenItems = new Set<PDFDict>();
  const todo: (PDFDict | undefined)[] = [dict(dict(cat.get(N('Outlines')))?.get(N('First')))];
  while (todo.length && seenItems.size < 200000) {
    const it = todo.pop();
    if (!it || seenItems.has(it)) continue;
    seenItems.add(it);
    holder(it, `bookmark '${text(look(it.get(N('Title'))))}'`, 'bookmarkActions');
    todo.push(dict(it.get(N('Next'))), dict(it.get(N('First'))));
  }
  return sites;
}

export async function findScripts(bytes: Uint8Array): Promise<FoundScript[]> {
  return scriptSites(await loadToRead(bytes)).flatMap((s) => s.found);
}
