const tr = {
  open: 'Aç', save: 'Kaydet', saveAs: 'Farklı kaydet', download: 'İndir', newDoc: 'Yeni', undo: 'Geri al', redo: 'Yinele',
  zoomIn: 'Yakınlaştır', zoomOut: 'Uzaklaştır', fitWidth: 'Genişliğe sığdır', search: 'Ara…', close: 'Kapat',
  dropHere: 'PDF dosyalarını buraya bırakın', or: 'veya', chooseFile: 'Dosya seç', createBlank: 'Boş belge oluştur',
  welcome: 'Yapay zekâ uyumlu, açık kaynak PDF editörü', privacy: 'Dosyalarınız bilgisayarınızdan çıkmaz.',
  pages: 'Sayfalar', tools: 'Araçlar', ai: 'AI Asistan', props: 'Belge', forms: 'Form',
  t_select: 'Seç', t_hand: 'El (kaydır)', t_text: 'Metin ekle', t_edittext: 'Metni düzenle', t_highlight: 'Vurgula', t_underline: 'Altını çiz', t_strike: 'Üstünü çiz', t_note: 'Not',
  t_pen: 'Kalem', t_rect: 'Dikdörtgen', t_ellipse: 'Elips', t_arrow: 'Ok', t_line: 'Çizgi', t_image: 'Resim', t_signature: 'İmza',
  t_whiteout: 'Beyazlat', t_redact: 'Karart', t_link: 'Bağlantı', t_stamp: 'Damga', t_model3d: '3B Model', t_eraser: 'Açıklama sil',
  rotateL: 'Sola döndür', rotateR: 'Sağa döndür', del: 'Sil', duplicate: 'Çoğalt', extract: 'Ayrı belge yap', insertBlank: 'Boş sayfa ekle',
  insertPdf: 'PDF ekle', selected: 'seçili', color: 'Renk', size: 'Boyut', width: 'Kalınlık', opacity: 'Saydamlık',
  run: 'Uygula', running: 'Çalışıyor…', done: 'Tamam', error: 'Hata', apiKey: 'Anthropic API anahtarı', model: 'Model',
  aiPlaceholder: 'Belgeyle ilgili bir şey isteyin: "3. sayfayı sil", "kişisel verileri karart", "özetle"…',
  aiHint: 'Asistan bu editördeki {n} PDF aracını kullanabilir ve sayfaları görebilir. Anahtarınız yalnızca bu tarayıcıda saklanır.',
  send: 'Gönder', stop: 'Durdur', clear: 'Temizle', bridgeOn: 'Claude bağlı', bridgeOff: 'MCP köprüsü yok',
  bridgeTip: 'UstaPDF MCP sunucusu çalışırken Claude Desktop / Claude Code burada açık belgeleri canlı düzenleyebilir.',
  editTextHint: 'Düzenleme modu: bir satıra tıklayın ya da metni seçin, değiştirip Enter’a basın (Esc vazgeçer).',
  typeText: 'Metni yazın, Enter ile bitirin (Shift+Enter yeni satır)', signHere: 'İmzanızı çizin', clearPad: 'Temizle', useSignature: 'Kullan',
  linkUrl: 'Bağlantı adresi (https://…) veya sayfa numarası', noteText: 'Not metni', stampText: 'Damga metni veya hazır: onaylandi, taslak, gizli, reddedildi, odendi, kopya',
  unsaved: 'kaydedilmemiş değişiklik', saved: 'Kaydedildi', confirmClose: 'Kaydedilmemiş değişiklikler var. Yine de kapatılsın mı?',
  info: 'Bilgi', metadata: 'Meta veri', outline: 'Yer imleri', attachments: 'Ekler', models3d: '3B modeller', annotations: 'Açıklamalar',
  noForm: 'Bu belgede form alanı yok.', fillApply: 'Formu uygula', page: 'Sayfa', of: '/',
  password: 'Bu PDF parola korumalı. Parolayı girin:', filesHint: 'Dosya gerektiren araçlar için dosyayı pencereye sürükleyin.',
  view3d: '3B görüntüle', export: 'Dışa aktar', reset: 'Sıfırla', wireframe: 'Tel kafes',
  r_edit: 'Düzenle', r_comment: 'Yorum', r_protect: 'Koruma', r_convert: 'Dönüştür', fillForm: 'Formu doldur',
  allTools: 'Tüm araçlar', allToolsTip: 'Tüm araçları sağ panelde listeler', collapseRibbon: 'Şeridi daralt', expandRibbon: 'Şeridi aç', dblClickTip: 'ya da sekmeye çift tıklayın', toggleThumbs: 'Sayfa önizleme panelini aç/kapat', doneSaveHint: 'tamamlandı. Dosyaya yazmak için Kaydet (Ctrl+S).', attachedHint: 'Dosya PDF\'e eklendi; sağdaki Belge sekmesinde “Ekler” altında görünür. Dosyaya yazmak için Kaydet (Ctrl+S).', toggleSide: 'Sağ paneli (AI Asistan, Araçlar…) aç/kapat',
  signedOpen: 'Bu belge dijital olarak imzalı ({n} imza). Zaman damgası ve LTV dışındaki her değişiklik imzayı geçersiz kılar.', signedBroke: 'Bu değişiklik belgedeki dijital imzayı geçersiz kıldı.', signedBrokeQ: 'Değişikliği geri almak ister misiniz? İmzayı korumak için düzenlemeleri imzalamadan önce yapın.', keepChange: 'Değişikliği koru', backupMade: 'Önceki hali yedeklendi',
  tsaTitle: 'Zaman damgası sunucusu', tsaHint: 'İmza zaman damgası, LTV ve belge zaman damgası bu sunucuyu kullanır. Boş bırakılırsa ücretsiz genel sunucu kullanılır. Giriş isteyen sunucular için kullanıcı adı ve şifre girin; şifre işletim sisteminin güvenli deposunda şifrelenerek saklanır ve belgelere yazılmaz.', tsaUrl: 'Sunucu adresi', tsaUser: 'Kullanıcı adı', tsaPassword: 'Şifre', tsaKeep: '(kayıtlı şifre korunur)', tsaSaved: 'Zaman damgası sunucusu kaydedildi', tsaCleared: 'Varsayılan zaman damgası sunucusu kullanılacak',
  activity: 'Günlük',
};

type Dict = typeof tr;

const en: Dict = {
  open: 'Open', save: 'Save', saveAs: 'Save as', download: 'Download', newDoc: 'New', undo: 'Undo', redo: 'Redo',
  zoomIn: 'Zoom in', zoomOut: 'Zoom out', fitWidth: 'Fit width', search: 'Search…', close: 'Close',
  dropHere: 'Drop PDF files here', or: 'or', chooseFile: 'Choose file', createBlank: 'Create blank document',
  welcome: 'AI-native, open-source PDF editor', privacy: 'Your files never leave your computer.',
  pages: 'Pages', tools: 'Tools', ai: 'AI Assistant', props: 'Document', forms: 'Form',
  t_select: 'Select', t_hand: 'Hand (pan)', t_text: 'Add text', t_edittext: 'Edit text', t_highlight: 'Highlight', t_underline: 'Underline', t_strike: 'Strike out', t_note: 'Note',
  t_pen: 'Pen', t_rect: 'Rectangle', t_ellipse: 'Ellipse', t_arrow: 'Arrow', t_line: 'Line', t_image: 'Image', t_signature: 'Signature',
  t_whiteout: 'White-out', t_redact: 'Redact', t_link: 'Link', t_stamp: 'Stamp', t_model3d: '3D model', t_eraser: 'Delete annotation',
  rotateL: 'Rotate left', rotateR: 'Rotate right', del: 'Delete', duplicate: 'Duplicate', extract: 'Extract to new', insertBlank: 'Insert blank page',
  insertPdf: 'Insert PDF', selected: 'selected', color: 'Colour', size: 'Size', width: 'Width', opacity: 'Opacity',
  run: 'Apply', running: 'Working…', done: 'Done', error: 'Error', apiKey: 'Anthropic API key', model: 'Model',
  aiPlaceholder: 'Ask anything about the document: "delete page 3", "redact personal data", "summarize"…',
  aiHint: 'The assistant can use all {n} PDF tools of this editor and look at pages. Your key is stored only in this browser.',
  send: 'Send', stop: 'Stop', clear: 'Clear', bridgeOn: 'Claude connected', bridgeOff: 'No MCP bridge',
  bridgeTip: 'While the UstaPDF MCP server runs, Claude Desktop / Claude Code can edit the documents open here, live.',
  editTextHint: 'Edit mode: click a line or select text, change it and press Enter (Esc cancels).',
  typeText: 'Type, press Enter to finish (Shift+Enter for a new line)', signHere: 'Draw your signature', clearPad: 'Clear', useSignature: 'Use',
  linkUrl: 'Link address (https://…) or a page number', noteText: 'Note text', stampText: 'Stamp text or preset: approved, draft, confidential, rejected, paid, copy',
  unsaved: 'unsaved changes', saved: 'Saved', confirmClose: 'There are unsaved changes. Close anyway?',
  info: 'Info', metadata: 'Metadata', outline: 'Bookmarks', attachments: 'Attachments', models3d: '3D models', annotations: 'Annotations',
  noForm: 'This document has no form fields.', fillApply: 'Apply form', page: 'Page', of: '/',
  password: 'This PDF is password protected. Enter the password:', filesHint: 'For tools that need a file, drag the file into the window.',
  view3d: 'View in 3D', export: 'Export', reset: 'Reset', wireframe: 'Wireframe',
  r_edit: 'Edit', r_comment: 'Comment', r_protect: 'Protect', r_convert: 'Convert', fillForm: 'Fill form',
  allTools: 'All tools', allToolsTip: 'Lists every tool in the side panel', collapseRibbon: 'Collapse toolbar', expandRibbon: 'Expand toolbar', dblClickTip: 'or double-click a tab', toggleThumbs: 'Show/hide the page thumbnails', doneSaveHint: 'done. Save (Ctrl+S) to write it to the file.', attachedHint: 'The file was attached to the PDF; it is listed under “Attachments” in the Document tab on the right. Save (Ctrl+S) to write it to the file.', toggleSide: 'Show/hide the side panel (AI Assistant, Tools…)',
  signedOpen: 'This document is digitally signed ({n} signature(s)). Any change except a time stamp or LTV data invalidates the signature.', signedBroke: 'This change invalidated the digital signature in the document.', signedBrokeQ: 'Undo the change? To keep a signature valid, edit before signing.', keepChange: 'Keep the change', backupMade: 'The previous version was backed up',
  tsaTitle: 'Time-stamp server', tsaHint: 'Signature time-stamps, LTV and document time-stamps use this server. Leave it empty to use the free public server. For servers that need a login enter a user name and password; the password is encrypted in the operating system key store and never written into documents.', tsaUrl: 'Server address', tsaUser: 'User name', tsaPassword: 'Password', tsaKeep: '(stored password is kept)', tsaSaved: 'Time-stamp server saved', tsaCleared: 'The default time-stamp server will be used',
  activity: 'Log',
};

export const lang: 'tr' | 'en' = (localStorage.getItem('ustapdf.lang') as any) ?? (navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en');
export const t: Dict = lang === 'tr' ? tr : en;

/** Turkish titles for the shared tool registry (English is the registry default). */
export const toolTitlesTr: Record<string, string> = {
  open_pdf: 'PDF aç', create_pdf: 'Boş PDF', text_to_pdf: 'Metinden PDF', images_to_pdf: 'Resimlerden PDF', list_documents: 'Açık belgeler',
  select_document: 'Belgeye geç', save_pdf: 'Kaydet', close_document: 'Belgeyi kapat', rename_document: 'Yeniden adlandır', undo: 'Geri al', redo: 'Yinele',
  get_history: 'Geçmiş', get_info: 'Belge bilgisi', get_text: 'Metni çıkar', get_text_layout: 'Konumlu metin', search_text: 'Metin ara', render_page: 'Sayfayı görüntüle',
  find_sensitive_data: 'Kişisel veri bul', compare_documents: 'Belgeleri karşılaştır', merge_documents: 'Birleştir', extract_pages: 'Sayfaları çıkar',
  split_document: 'Böl', delete_pages: 'Sayfa sil', rotate_pages: 'Döndür', reorder_pages: 'Sırala', move_pages: 'Sayfa taşı', duplicate_pages: 'Çoğalt',
  reverse_pages: 'Ters çevir', insert_blank_pages: 'Boş sayfa ekle', insert_pdf: 'PDF ekle', crop_pages: 'Kırp', resize_pages: 'Sayfa boyutu', n_up: 'Çoklu sayfa (N-up)',
  add_text: 'Metin ekle', add_image: 'Resim / imza ekle', add_shapes: 'Şekil çiz', whiteout: 'Beyazlat', add_watermark: 'Filigran', add_header_footer: 'Üst/alt bilgi',
  add_page_numbers: 'Sayfa numarası', add_stamp: 'Damga', highlight_text: 'Vurgula', add_note: 'Yapışkan not', add_text_box_annotation: 'Metin kutusu (düzenlenebilir)',
  add_link: 'Bağlantı ekle', list_annotations: 'Açıklamalar', remove_annotations: 'Açıklamaları sil', flatten: 'Düzleştir', list_form_fields: 'Form alanları',
  fill_form: 'Formu doldur', create_form_field: 'Form alanı oluştur', set_metadata: 'Meta veri', get_outline: 'Yer imleri', set_outline: 'Yer imlerini ayarla',
  list_attachments: 'Ekler', add_attachment: 'Dosya ekle', extract_attachment: 'Eki çıkar', remove_attachments: 'Ekleri sil', redact: 'Karart (kalıcı)',
  encrypt_pdf: 'Parola koru', decrypt_pdf: 'Parolayı kaldır', sanitize: 'Gizli verileri temizle', optimize: 'Optimize et (kayıpsız)',
  compress_as_images: 'Sıkıştır (resme çevir)', ocr: 'OCR (metin tanıma)', export_images: 'Resim olarak dışa aktar', export_text: 'Metin dosyası',
  run_pipeline: 'Toplu işlem', add_3d_model: '3B model ekle', list_3d_models: '3B modeller', extract_3d_model: '3B modeli çıkar',
  extract_tables: 'Tabloları çıkar', export_document: "PDF'yi Word / Excel / Markdown / HTML'e dönüştür", convert_to_pdf: "Office / HTML'den PDF",
  replace_text: 'Metni değiştir (yerinde)', compare_visual: 'Görsel karşılaştırma', create_certificate: 'İmza sertifikası oluştur', sign_pdf: 'Dijital imza (sertifika)',
  verify_signatures: 'İmzaları doğrula', add_ltv: 'Uzun süreli doğrulama (LTV)', timestamp_pdf: 'Belge zaman damgası', convert_to_pdfa: "PDF/A'ya dönüştür (arşiv)", check_pdfa: 'PDF/A denetimi', check_accessibility: 'Erişilebilirlik denetimi',
  improve_accessibility: 'Erişilebilirliği iyileştir', auto_tag: 'Otomatik etiketle (erişilebilirlik)', set_alt_text: 'Resim alternatif metni', extract_embedded_images: 'Gömülü resimleri çıkar', add_qr_code: 'QR kod ekle',
  save_workflow: 'İş akışını kaydet', list_workflows: 'Kayıtlı iş akışları', run_workflow: 'İş akışını çalıştır', delete_workflow: 'İş akışını sil', batch_process: 'Çok dosyayı işle (toplu)',
};

export const categoryTitles: Record<string, string> = lang === 'tr'
  ? { document: 'Belge', inspect: 'İncele', pages: 'Sayfalar', content: 'İçerik', annotate: 'Açıklama', forms: 'Formlar', security: 'Güvenlik', convert: 'Dönüştür', automation: 'Otomasyon', model3d: '3B' }
  : { document: 'Document', inspect: 'Inspect', pages: 'Pages', content: 'Content', annotate: 'Annotate', forms: 'Forms', security: 'Security', convert: 'Convert', automation: 'Automation', model3d: '3D' };

export function toolTitle(name: string, fallback: string) {
  return lang === 'tr' ? toolTitlesTr[name] ?? fallback : fallback;
}
