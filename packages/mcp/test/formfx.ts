/* A form made the way Acrobat makes one: fields whose Format / Validate / Calculate tabs use the built-in options,
 * stored as AF* JavaScript calls, and a calculation order (/CO). */
import { PDFDocument, PDFName, PDFHexString, StandardFonts, rgb } from '@cantoo/pdf-lib';

export async function acrobatForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  const js = (code: string) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(code) });
  const fields: Record<string, any> = {};
  let y = 780;
  const add = (name: string, label: string, aa: { F?: string; K?: string; V?: string; C?: string }, readOnly = false) => {
    page.drawText(label, { x: 50, y: y + 6, size: 11, font });
    const f = form.createTextField(name);
    f.addToPage(page, { x: 250, y, width: 200, height: 22, font });
    if (readOnly) f.enableReadOnly();
    const dict: Record<string, any> = {};
    for (const [k, v] of Object.entries(aa)) if (v) dict[k] = js(v);
    if (Object.keys(dict).length) f.acroField.dict.set(PDFName.of('AA'), doc.context.obj(dict));
    fields[name] = f;
    y -= 34;
  };
  const eur = 'AFNumber_Format(2, 2, 0, 0, " €", false);';
  const eurK = 'AFNumber_Keystroke(2, 2, 0, 0, " €", false);';
  add('qty1', 'Miktar 1', { K: 'AFNumber_Keystroke(0, 2, 0, 0, "", true);', F: 'AFNumber_Format(0, 2, 0, 0, "", true);', V: 'AFRange_Validate(true, 0, true, 100);' });
  add('price1', 'Fiyat 1', { K: eurK, F: eur });
  add('line1', 'Tutar 1', { F: eur, C: '/** BVCALC qty1*price1 EVCALC **/ event.value = AFMakeNumber(getField("qty1").value)*AFMakeNumber(getField("price1").value);' }, true);
  add('qty2', 'Miktar 2', { K: 'AFNumber_Keystroke(0, 2, 0, 0, "", true);', F: 'AFNumber_Format(0, 2, 0, 0, "", true);' });
  add('price2', 'Fiyat 2', { K: eurK, F: eur });
  add('line2', 'Tutar 2', { F: eur, C: '/** BVCALC qty2*price2 EVCALC **/ event.value = 0;' }, true);
  add('discount', 'Indirim (%)', { K: 'AFPercent_Keystroke(1, 2);', F: 'AFPercent_Format(1, 2);' });
  add('subtotal', 'Ara toplam', { F: eur, C: 'AFSimple_Calculate("SUM", new Array ("line1", "line2"));' }, true);
  add('vat', 'KDV %20', { F: eur, C: '/** BVCALC subtotal * 0.2 - subtotal * discount EVCALC **/' }, true);
  add('total', 'Genel toplam', { F: 'AFNumber_Format(2, 2, 3, 0, " TL", false);', C: 'AFSimple_Calculate("SUM", ["subtotal", "vat"]);' }, true);
  add('date', 'Tarih', { K: 'AFDate_KeystrokeEx("dd.mm.yyyy");', F: 'AFDate_FormatEx("dd.mm.yyyy");' });
  add('time', 'Saat', { K: 'AFTime_Keystroke(0);', F: 'AFTime_Format(0);' });
  add('phone', 'Telefon', { K: 'AFSpecial_Keystroke(2);', F: 'AFSpecial_Format(2);' });
  add('code', 'Kod', { K: 'AFSpecial_KeystrokeEx("AA-9999");' });
  add('note', 'Not (ozel betik)', { F: 'event.value = event.value.toUpperCase();' });
  page.drawText('Kargo (+50)', { x: 50, y: y + 6, size: 11, font });
  const ship = form.createCheckBox('shipping');
  ship.addToPage(page, { x: 250, y, width: 18, height: 18 });
  y -= 34;
  page.drawText('Sehir', { x: 50, y: y + 6, size: 11, font });
  const city = form.createDropdown('city');
  city.addOptions(['Ankara', 'Istanbul', 'Izmir']);
  city.addToPage(page, { x: 250, y, width: 200, height: 22, font });
  y -= 34;
  add('balance', 'Bakiye', { F: 'AFNumber_Format(2, 0, 3, 0, "$", true);', C: '/** BVCALC 100 - total EVCALC **/' }, true);
  add('short', 'Kisa (en fazla 6)', { F: 'AFNumber_Format(2, 0, 0, 0, "$", true);' });
  fields.short.setMaxLength(6);
  add('broken', 'Bozuk eylem', {});
  fields.broken.acroField.dict.set(PDFName.of('AA'), doc.context.obj([1]));
  form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj(['line1', 'line2', 'subtotal', 'vat', 'total'].map((n) => fields[n].ref)));
  return doc.save();
}

/** A flat form as printed forms are made: drawn boxes and lines with labels next to them, no fields. */
export async function flatForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  // top-left coordinates, as the tools use them
  const box = (x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y: 842 - y - h, width: w, height: h, borderWidth: 0.8, borderColor: rgb(0, 0, 0) });
  const text = (s: string, x: number, y: number, size = 10) => page.drawText(s, { x, y: 842 - y - size, size, font });
  const line = (x1: number, x2: number, y: number) => page.drawLine({ start: { x: x1, y: 842 - y }, end: { x: x2, y: 842 - y }, thickness: 0.8, color: rgb(0, 0, 0) });
  // label | empty cell rows
  box(50, 60, 120, 24); text('Ad Soyad', 55, 67); box(170, 60, 375, 24);
  box(50, 84, 120, 24); text('Telefon', 55, 91); box(170, 84, 150, 24); box(320, 84, 80, 24); text('E-posta', 325, 91); box(400, 84, 145, 24);
  // a column table: heading row, two empty rows
  box(50, 140, 300, 20); text('Urun', 55, 145); box(350, 140, 100, 20); text('Adet', 355, 145);
  for (const y of [160, 180]) { box(50, y, 300, 20); box(350, y, 100, 20); }
  // check boxes with their label on the right
  box(50, 230, 10, 10); text('Onayliyorum', 65, 230);
  box(200, 230, 10, 10); text('Kabul etmiyorum', 215, 230);
  // "Label:" then empty space, an underline, a dotted blank
  text('Tarih:', 50, 270);
  text('Imza', 50, 310); line(80, 260, 320);
  text('Adres', 50, 350); text('.'.repeat(60), 80, 350);
  // a big box with its label inside, at the top
  box(50, 400, 495, 90); text('Notlar', 56, 406);
  return doc.save();
}

/** A page with two layers ("Ölçüler", "Notlar"), each holding a filled square, the second one hidden. */
export async function layeredDoc(): Promise<Uint8Array> {
  const { PDFDocument, PDFName, PDFHexString } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const ctx = doc.context;
  const g1 = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText('Ölçüler') }));
  const g2 = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFHexString.fromText('Notlar') }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [g1, g2], D: { Order: [g1, g2], OFF: [g2] } }));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Properties: { L1: g1, L2: g2 } }));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream('/OC /L1 BDC 1 0 0 rg 20 20 100 100 re f EMC\n/OC /L2 BDC 0 0 1 rg 160 20 100 100 re f EMC')));
  return doc.save();
}
