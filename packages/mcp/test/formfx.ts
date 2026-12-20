/* A form made the way Acrobat makes one: fields whose Format / Validate / Calculate tabs use the built-in options,
 * stored as AF* JavaScript calls, and a calculation order (/CO). */
import { PDFDocument, PDFName, PDFHexString, StandardFonts } from '@cantoo/pdf-lib';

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
