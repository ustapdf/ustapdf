/*
 * Names of the choices in the forms of the tools, in the user's words. A choice is looked up with its tool and
 * field first ("ocr.editable"), then by itself. test/report.ts makes sure that none is missing.
 */
type Names = Record<string, [tr: string, en: string]>;

export const CHOICES: Names = {
  searchable: ['Aranabilir görüntü (sayfa aynen kalır)', 'Searchable image (page unchanged)'],
  'ocr.editable': ['Düzenlenebilir metin (yazılar gerçek metne çevrilir)', 'Editable text (words become real text)'],
  'export_document.editable': ['Düzenlenebilir metin kutuları', 'Editable text boxes'], 'export_document.image': ['Yalnızca sayfa resmi', 'Only a picture of the page'],
  flow: ['Kolay düzenleme (önerilen)', 'Easy to edit (recommended)'], exact: ['Birebir görünüm (her satır sayfadaki yerinde biter)', 'Exact look (every line ends as on the page)'],
  docx: ['Word (.docx)', 'Word (.docx)'], xlsx: ['Excel (.xlsx)', 'Excel (.xlsx)'], pptx: ['PowerPoint (.pptx)', 'PowerPoint (.pptx)'], html: ['Web sayfası (.html)', 'Web page (.html)'],
  md: ['Markdown (.md)', 'Markdown (.md)'], txt: ['Düz metin (.txt)', 'Plain text (.txt)'], csv: ['Tablo metni (.csv)', 'Table as text (.csv)'], json: ['JSON (.json)', 'JSON (.json)'], pdf: ['PDF', 'PDF'],
  fdf: ['Form verisi (.fdf)', 'Form data (.fdf)'], xfdf: ['PDF programları için (.xfdf)', 'For PDF programs (.xfdf)'],
  png: ['PNG (kayıpsız)', 'PNG (lossless)'], jpeg: ['JPEG (küçük dosya)', 'JPEG (small file)'], webp: ['WebP', 'WebP'], tiff: ['TIFF', 'TIFF'], images: ['Ayrı resimler', 'Separate pictures'],
  'top-left': ['Üst sol', 'Top left'], 'top-center': ['Üst orta', 'Top centre'], 'top-right': ['Üst sağ', 'Top right'], 'bottom-left': ['Alt sol', 'Bottom left'], 'bottom-center': ['Alt orta', 'Bottom centre'], 'bottom-right': ['Alt sağ', 'Bottom right'],
  left: ['Sol', 'Left'], center: ['Orta', 'Centre'], right: ['Sağ', 'Right'], 'booklet.left': ['Soldan ciltli', 'Bound on the left'], 'booklet.right': ['Sağdan ciltli', 'Bound on the right'],
  'add_watermark.center': ['Sayfanın ortasında bir kez', 'Once, in the middle of the page'], tile: ['Sayfa boyunca yinelenen', 'Repeated over the page'],
  over: ['Sayfanın üstüne', 'On top of the page'], under: ['Sayfanın altına', 'Under the page'],
  'overlay_pdf.first': ['İlk sayfası tüm sayfalara', 'Its first page on every page'], 'overlay_pdf.pages': ['Sayfa sayfa eşleştir', 'Page by page'], repeat: ['Sayfaları sırayla yinele', 'Repeat its pages in turn'],
  up: ['Yukarı', 'Up'], down: ['Aşağı', 'Down'], first: ['En başa', 'To the beginning'], last: ['En sona', 'To the end'],
  'resize_pages.fit': ['İçeriği sığdır (oran korunur)', 'Fit the content (keeps its proportions)'], stretch: ['İçeriği yay (oran bozulabilir)', 'Stretch the content'], canvas: ['Yalnızca kâğıdı değiştir', 'Change the paper only'],
  shrink: ['Sığmazsa yazıyı küçült', 'Make the text smaller if it does not fit'], reflow: ['Paragrafı yeniden diz', 'Set the paragraph again'], overflow: ['Olduğu gibi yaz (taşabilir)', 'As it is (may stick out)'],
  rotate: ['Döndür', 'Rotate'], move: ['Taşı veya boyutlandır', 'Move or resize'], replace: ['Başka resimle değiştir', 'Replace with another picture'], delete: ['Sil', 'Delete'],
  header: ['Üst bilgi', 'Header'], footer: ['Alt bilgi', 'Footer'], watermark: ['Filigran', 'Watermark'],
  every: ['Belirli sayıda sayfada bir', 'Every so many pages'], ranges: ['Sayfa aralıklarına göre', 'By page ranges'], bookmarks: ['Yer imlerine göre', 'At the bookmarks'], single: ['Her sayfa ayrı', 'Every page by itself'], size: ['Dosya boyutuna göre', 'By file size'],
  rows: ['Satır satır (soldan sağa)', 'Row by row'], columns: ['Sütun sütun (yukarıdan aşağı)', 'Column by column'], names: ['Alan adına göre', 'By field name'],
  Highlight: ['Vurgula', 'Highlight'], Underline: ['Altını çiz', 'Underline'], StrikeOut: ['Üstünü çiz', 'Strike out'], Squiggly: ['Dalgalı altını çiz', 'Squiggly underline'],
  Note: ['Not', 'Note'], Comment: ['Yorum', 'Comment'], Help: ['Soru işareti', 'Question mark'], Insert: ['Ekleme işareti', 'Insert mark'], Key: ['Anahtar', 'Key'], NewParagraph: ['Yeni paragraf işareti', 'New paragraph mark'], Paragraph: ['Paragraf işareti', 'Paragraph mark'],
  rectangle: ['Dikdörtgen', 'Rectangle'], ellipse: ['Elips', 'Ellipse'], line: ['Çizgi', 'Line'], arrow: ['Ok', 'Arrow'], polygon: ['Çokgen', 'Polygon'], polyline: ['Kırık çizgi', 'Connected lines'], ink: ['Serbest çizim', 'Freehand'], cloud: ['Bulut', 'Cloud'], caret: ['Ekleme işareti (^)', 'Caret (^)'],
  text: ['Metin kutusu', 'Text box'], checkbox: ['Onay kutusu', 'Check box'], radio: ['Seçenek düğmesi', 'Radio button'], dropdown: ['Açılır liste', 'Drop-down list'], listbox: ['Liste kutusu', 'List box'], button: ['Düğme', 'Button'],
  signature: ['İmza çizme alanı', 'Drawn signature'], digital_signature: ['Dijital imza alanı', 'Digital signature'], 'create_form_field.date': ['Tarih', 'Date'],
  print: ['Yazdır', 'Print'], reset: ['Formu temizle', 'Clear the form'], url: ['Bağlantı aç', 'Open a link'],
  date: ['Tarih', 'Date'], time: ['Saat', 'Time'], number: ['Sayı', 'Number'], percent: ['Yüzde', 'Per cent'], none: ['Yok', 'None'],
  SUM: ['Toplam', 'Sum'], AVG: ['Ortalama', 'Average'], PRD: ['Çarpım', 'Product'], MIN: ['En küçük', 'Smallest'], MAX: ['En büyük', 'Largest'],
  decimal: ['1, 2, 3', '1, 2, 3'], roman: ['i, ii, iii', 'i, ii, iii'], ROMAN: ['I, II, III', 'I, II, III'], letters: ['a, b, c', 'a, b, c'], LETTERS: ['A, B, C', 'A, B, C'], 'set_page_labels.none': ['Numarasız', 'No number'],
  creditCard: ['Kart numarası', 'Card number'], email: ['E-posta adresi', 'E-mail address'], iban: ['IBAN', 'IBAN'], ipAddress: ['IP adresi', 'IP address'], phone: ['Telefon', 'Phone'], tckn: ['T.C. kimlik no', 'Turkish ID number'],
  L: ['Düşük', 'Low'], M: ['Orta', 'Medium'], Q: ['Yüksek', 'High'], H: ['En yüksek (üzeri kısmen kapansa da okunur)', 'Highest (readable even if partly covered)'],
  auto: ['Otomatik', 'Automatic'], vector: ['Yazılar yazı kalsın', 'Text stays text'], raster: ['Sayfaları resme çevir', 'Turn pages into pictures'],
  builtin: ['UstaPDF', 'UstaPDF'], libreoffice: ['LibreOffice', 'LibreOffice'], quick: ['Hızlı denetim', 'Quick check'], verapdf: ['veraPDF (tam denetim)', 'veraPDF (full check)'],
  append: ['Sayfa olarak sona ekle', 'Add as pages at the end'], embed: ['Dosya olarak içine koy', 'Put inside as files'], 'convert_to_pdf.none': ['Ekleri alma', 'Leave them out'],
  pades: ['PAdES (önerilen)', 'PAdES (recommended)'], pkcs7: ['PKCS#7 (eski programlar için)', 'PKCS#7 (for old programs)'],
  tr: ['Türkçe', 'Turkish'], en: ['İngilizce', 'English'],
  '1a': ['PDF/A-1a', 'PDF/A-1a'], '1b': ['PDF/A-1b', 'PDF/A-1b'], '2a': ['PDF/A-2a', 'PDF/A-2a'], '2b': ['PDF/A-2b (önerilen)', 'PDF/A-2b (recommended)'], '2u': ['PDF/A-2u', 'PDF/A-2u'], '3a': ['PDF/A-3a', 'PDF/A-3a'], '3b': ['PDF/A-3b', 'PDF/A-3b'], '3u': ['PDF/A-3u', 'PDF/A-3u'], 4: ['PDF/A-4', 'PDF/A-4'], '4e': ['PDF/A-4e', 'PDF/A-4e'], '4f': ['PDF/A-4f', 'PDF/A-4f'],
  x1a: ['PDF/X-1a', 'PDF/X-1a'], x4: ['PDF/X-4', 'PDF/X-4'], ua1: ['PDF/UA-1', 'PDF/UA-1'], ua2: ['PDF/UA-2', 'PDF/UA-2'],
  native: ['3B olarak sayfaya', 'As 3D on the page'], attachment: ['Dosya eki olarak', 'As an attached file'],
  white: ['Beyaz ışık', 'White light'], day: ['Gün ışığı', 'Daylight'], night: ['Gece', 'Night'], hard: ['Sert ışık', 'Hard light'], primary: ['Ana renkler', 'Primary colours'], blue: ['Mavi', 'Blue'], red: ['Kırmızı', 'Red'], cube: ['Küp ışığı', 'Cube light'], cad: ['Teknik çizim', 'CAD'], headlamp: ['Bakış yönünden ışık', 'Light from the viewer'], artwork: ['Modelin kendi ışığı', "The model's own light"], 'add_3d_model.none': ['Işıksız', 'No light'],
  'center-left': ['Sol orta', 'Middle left'], 'center-right': ['Sağ orta', 'Middle right'], thumbnails: ['Sayfa küçük resimleri', 'Page thumbnails'], attachments: ['Ekler', 'Attachments'], layers: ['Katmanlar', 'Layers'], fullscreen: ['Tam ekran', 'Full screen'], continuous: ['Tek sütun, sürekli', 'One column, continuous'], two: ['İki sayfa yan yana', 'Two pages'], twoContinuous: ['İki sayfa, sürekli', 'Two pages, continuous'], twoCover: ['İki sayfa, kapak ayrı', 'Two pages with a cover'], twoCoverContinuous: ['İki sayfa, sürekli, kapak ayrı', 'Two pages, continuous, with a cover'], 'set_open_view.bookmarks': ['Yer imleri', 'Bookmarks'], 'set_open_view.none': ['Panel açılmasın', 'No panel'], 'set_open_view.single': ['Tek sayfa', 'Single page'], Accepted: ['Kabul edildi', 'Accepted'], Rejected: ['Reddedildi', 'Rejected'], Cancelled: ['İptal edildi', 'Cancelled'], Completed: ['Tamamlandı', 'Completed'], None: ['Durum yok', 'No state'],
  // the kinds of tags of an accessible PDF
  Document: ['Belge', 'Document'], Part: ['Bölüm (kısım)', 'Part'], Art: ['Makale', 'Article'], Sect: ['Bölüm', 'Section'], Div: ['Grup', 'Group'], BlockQuote: ['Uzun alıntı', 'Block quote'], Caption: ['Resim veya tablo yazısı', 'Caption'], TOC: ['İçindekiler', 'Table of contents'], TOCI: ['İçindekiler satırı', 'Contents entry'], Index: ['Dizin', 'Index'], NonStruct: ['Yapısı olmayan', 'No structure'], Private: ['Programa özel', 'Private'], H1: ['Başlık 1', 'Heading 1'], H2: ['Başlık 2', 'Heading 2'], H3: ['Başlık 3', 'Heading 3'], H4: ['Başlık 4', 'Heading 4'], H5: ['Başlık 5', 'Heading 5'], H6: ['Başlık 6', 'Heading 6'], 'edit_tag.H': ['Başlık', 'Heading'], 'edit_tag.L': ['Liste', 'List'], P: ['Paragraf', 'Paragraph'], LI: ['Liste öğesi', 'List item'], Lbl: ['Madde işareti', 'List label'], LBody: ['Madde metni', 'List item text'], Table: ['Tablo', 'Table'], TR: ['Tablo satırı', 'Table row'], TH: ['Tablo başlık hücresi', 'Table heading cell'], TD: ['Tablo hücresi', 'Table cell'], THead: ['Tablo başlığı', 'Table head'], TBody: ['Tablo gövdesi', 'Table body'], TFoot: ['Tablo altı', 'Table foot'], Span: ['Metin parçası', 'Piece of text'], Quote: ['Alıntı', 'Quotation'], Reference: ['Gönderme', 'Reference'], BibEntry: ['Kaynakça girdisi', 'Bibliography entry'], Code: ['Program kodu', 'Code'], Link: ['Bağlantı', 'Link'], Annot: ['Açıklama', 'Annotation'], Figure: ['Resim', 'Figure'], Formula: ['Formül', 'Formula'], Form: ['Form alanı', 'Form field'], 'edit_tag.Note': ['Dipnot', 'Footnote'], 'edit_tag.Artifact': ['Süs (okunmaz)', 'Decoration (not read)'],
};

/** The name of a choice of a tool in the user's language; the choice itself when it has none. */
export const choiceName = (tool: string, value: string, tr: boolean): string => (CHOICES[`${tool}.${value}`] ?? CHOICES[value])?.[tr ? 0 : 1] ?? value;
