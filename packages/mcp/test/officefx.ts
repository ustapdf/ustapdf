/* Small Office files with charts, headers/footers and footnotes, built in code for the converter tests. */
type Zip = (files: Record<string, string | Uint8Array>) => Uint8Array;
export function chartXml({ type = "bar", dir = "col", grouping = "clustered", title = "Satışlar", cats = ["Ocak", "Şubat", "Mart", "Nisan"], series = [["2025", [12, 19, 7, 15]], ["2026", [14, 22, 11, 18]]] as [string, number[]][] }: { type?: string; dir?: string; grouping?: string; title?: string; cats?: string[]; series?: [string, number[]][] } = {}) {
  const pts = (arr, num) => `<c:ptCount val="${arr.length}"/>` + arr.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('');
  const ser = series.map(([n, v], i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx><c:strRef><c:f>S!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${n}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
    `<c:cat><c:strRef><c:f>S!$A$2:$A$5</c:f><c:strCache>${pts(cats)}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>S!$B$2:$B$5</c:f><c:numCache><c:formatCode>General</c:formatCode>${pts(v)}</c:numCache></c:numRef></c:val></c:ser>`).join('');
  const body = type === 'bar' ? `<c:barChart><c:barDir val="${dir}"/><c:grouping val="${grouping}"/>${ser}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
    : type === 'pie' ? `<c:pieChart><c:varyColors val="1"/>${ser}</c:pieChart>` : `<c:${type}Chart><c:grouping val="standard"/>${ser}<c:axId val="1"/><c:axId val="2"/></c:${type}Chart>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:chart>` +
    (title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${title}</a:t></a:r></a:p></c:rich></c:tx></c:title>` : '') + `<c:plotArea>${body}</c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`;
}
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
const p = (t, extra = '') => `<w:p>${extra}<w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
export function docx(zip: Zip) {
  const long = 'Bu paragraf dipnot ve sayfa düzeni testinde kullanılan uzun bir metindir; satırlar sayfanın sonuna kadar akar. '.repeat(6);
  const paras = [];
  for (let i = 1; i <= 14; i++) paras.push(i === 2
    ? `<w:p><w:r><w:t xml:space="preserve">Sözleşmenin ikinci maddesi</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="1"/></w:r><w:r><w:t xml:space="preserve"> yürürlüktedir ve son not</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r><w:r><w:t>.</w:t></w:r></w:p>`
    : i === 5 ? `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdC1"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
    : i === 9 ? `<w:p><w:r><w:t xml:space="preserve">Dokuzuncu paragraf</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r><w:r><w:t xml:space="preserve"> ${long}</w:t></w:r></w:p>`
    : p(`${i}. ${long}`));
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${paras.join('')}<w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/><w:headerReference w:type="first" r:id="rIdH2"/><w:footerReference w:type="default" r:id="rIdF1"/><w:titlePg/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708"/></w:sectPr></w:body></w:document>`;
  const hdr = (t) => `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p></w:hdr>`;
  const ftr = `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t xml:space="preserve">Sayfa </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> / </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>3</w:t></w:r></w:fldSimple></w:p></w:ftr>`;
  const notes = (tag, items) => `<?xml version="1.0" encoding="UTF-8"?><w:${tag}s ${W}><w:${tag} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${tag}>` +
    items.map(([id, t]) => `<w:${tag} w:id="${id}"><w:p><w:r><w:${tag}Ref/></w:r><w:r><w:t xml:space="preserve"> ${t}</w:t></w:r></w:p></w:${tag}>`).join('') + `</w:${tag}s>`;
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'word/document.xml': doc,
    'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdH1" Type="header" Target="header1.xml"/><Relationship Id="rIdH2" Type="header" Target="header2.xml"/><Relationship Id="rIdF1" Type="footer" Target="footer1.xml"/><Relationship Id="rIdC1" Type="chart" Target="charts/chart1.xml"/></Relationships>`,
    'word/header1.xml': hdr('UstaPDF Test Belgesi — Gizli'), 'word/header2.xml': hdr('İLK SAYFA BAŞLIĞI'), 'word/footer1.xml': ftr,
    'word/footnotes.xml': notes('footnote', [[1, 'Birinci dipnot: 2026 tarihli ek protokol.'], [2, 'İkinci dipnot metni.']]),
    'word/endnotes.xml': notes('endnote', [[1, 'Son not: kaynakça.']]),
    'word/charts/chart1.xml': chartXml(),
    'word/styles.xml': `<?xml version="1.0"?><w:styles ${W}/>`,
  });
}
export function xlsx(zip: Zip) {
  const rows = [['Ay', 'Gelir', 'Gider'], ['Ocak', 120, 80], ['Şubat', 150, 95], ['Mart', 170, 110]];
  const cell = (v, r, c) => `<c r="${'ABC'[c]}${r}"${typeof v === 'string' ? ' t="inlineStr"><is><t>' + v + '</t></is></c>' : '><v>' + v + '</v></c>'}`;
  return zip({
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Özet" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => cell(v, i + 1, c)).join('')}</row>`).join('')}</sheetData><headerFooter><oddHeader>&amp;L&amp;A&amp;RGizli</oddHeader><oddFooter>&amp;CSayfa &amp;P / &amp;N</oddFooter></headerFooter><drawing r:id="rId1"/></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
    'xl/drawings/drawing1.xml': `<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:twoCellAnchor><xdr:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>`,
    'xl/drawings/_rels/drawing1.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="chart" Target="../charts/chart1.xml"/></Relationships>`,
    'xl/charts/chart1.xml': chartXml({ type: 'line', title: 'Gelir / Gider', cats: ['Ocak', 'Şubat', 'Mart'], series: [['Gelir', [120, 150, 170]], ['Gider', [80, 95, 110]]] }),
  });
}
export function pptx(zip: Zip) {
  const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
  return zip({
    'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<?xml version="1.0"?><p:sld ${P}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="228600"/><a:ext cx="8229600" cy="700000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="3200"/><a:t>Pazar Payı</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="C"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="1371600" y="1143000"/><a:ext cx="6400800" cy="5029200"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId2"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="chart" Target="../charts/chart1.xml"/></Relationships>`,
    'ppt/charts/chart1.xml': chartXml({ type: 'pie', title: 'Pazar Payı 2026', cats: ['UstaPDF', 'Diğer A', 'Diğer B', 'Diğer C'], series: [['Pay', [45, 25, 20, 10]]] }),
  });
}
