/*
 * What a tool says, in the user's own words. The tools answer in English for the AI, the log and the problem
 * report; on the screen a person reads one plain sentence: what happened and what to do next.
 * Kept free of the page and the language files, so test/say.ts can run it by itself.
 */
export interface Said { text: string; data?: unknown; isError?: boolean; warnings?: string[] }
type Line = [when: RegExp, tr: string, en: string];

/** $1, $2… are the parts the pattern caught. */
const fill = (s: string, m: RegExpMatchArray) => s.replace(/\$(\d)/g, (_, n) => m[+n] ?? '');
const pick = (lines: Line[], text: string, tr: boolean) => { for (const [re, a, b] of lines) { const m = text.match(re); if (m) return fill(tr ? a : b, m); } return undefined; };

const REFUSED: Line[] = [
  [/Kaydetme iptal edildi|Saving was cancelled/, 'Kaydetmekten vazgeçtiniz; dosya oluşturulmadı.', 'You cancelled; no file was made.'],
  [/is restricted\b|restricted PDF cannot be changed/, 'Belgenin yazarı bu değişikliğe izin vermiyor. Sekmedeki kilide tıklayıp sahip parolasını girerseniz yapılabilir.', 'The author does not allow this change. Click the lock on the tab and enter the owner password to do it.'],
  [/is password protected/, 'Bu PDF parolalı; açmak için parolası gerekiyor.', 'This PDF needs a password to open.'],
  [/Wrong password/, 'Parola yanlış.', 'The password is wrong.'],
  [/Could not decrypt this PDF/, 'Parola bu belgeyi açmadı.', 'The password did not open this document.'],
  [/That file is not a PDF|This is not a PDF file/, 'Bu dosya bir PDF değil. PDF yapmak için Dönüştür sekmesini kullanın.', 'This file is not a PDF. Use the Convert tab to make it one.'],
  [/^open_pdf failed|Could not parse PDF|No (?:objects|pages) could be recovered|could not be repaired/, 'Bu PDF okunamadı: dosya hasarlı ya da eksik inmiş. Yeniden indirin ya da Onar aracını deneyin.', 'This PDF could not be read: the file is damaged or incomplete. Download it again or try the Repair tool.'],
  [/^"([^"]*)" was not found in the given area/, '“$1” seçtiğiniz alanda bulunamadı.', '“$1” was not found in the area you chose.'],
  [/^"([^"]*)" was not found/, '“$1” bulunamadı. Daha kısa bir parçasını deneyin; sayfa taranmışsa önce metin tanıma çalıştırın.', '“$1” was not found. Try a shorter part of it; on a scanned page run text recognition first.'],
  [/Matches were found only in rotated text/, 'Yazı yalnızca eğik ya da dik yazılmış yerlerde bulundu; oralarda değiştirilemiyor. Üstünü kapatıp yeni yazıyı Metin ekle ile yazabilirsiniz.', 'It was found only in rotated text, which cannot be replaced. Cover it and write the new text with Add text.'],
  [/Cannot delete every page/, 'Bütün sayfalar silinemez; belgede en az bir sayfa kalmalı.', 'At least one page must stay in the document.'],
  [/Every page looks blank/, 'Bütün sayfalar boş görünüyor; hiçbiri silinmedi.', 'Every page looks blank; none was removed.'],
  [/Page (\d+) is out of range \(document has (\d+)/, '$1. sayfa yok; belge $2 sayfa.', 'There is no page $1; the document has $2.'],
  [/The document has pages 1-(\d+)/, 'Bu sayfa yok; belge $1 sayfa.', 'There is no such page; the document has $1.'],
  [/Invalid page "/, 'Sayfaları 1-3, 5 biçiminde yazın.', 'Write the pages like 1-3, 5.'],
  [/No pages selected|Order is empty/, 'Hiç sayfa seçilmedi.', 'No pages are selected.'],
  [/Nothing to undo/, 'Geri alınacak bir şey yok.', 'There is nothing to undo.'],
  [/Nothing to redo/, 'Yinelenecek bir şey yok.', 'There is nothing to redo.'],
  [/No document is open|No open document/, 'Önce bir belge açın.', 'Open a document first.'],
  [/Nothing to merge/, 'Birleştirmek için en az iki belge seçin.', 'Choose at least two documents to merge.'],
  [/Invalid color/, 'Renk tanınmadı. #1565c0 gibi bir kod yazın.', 'The colour was not recognised. Write a code like #1565c0.'],
  [/Unknown page size/, 'Sayfa boyutu tanınmadı. A4, A3, Letter gibi bir ad yazın.', 'The page size was not recognised. Write a name like A4, A3 or Letter.'],
  [/Crop leaves no visible area/, 'Bu kırpma sayfada görünür bir şey bırakmıyor; daha geniş bir alan seçin.', 'This crop leaves nothing to see; choose a larger area.'],
  [/Rotation must be a multiple of 90/, 'Sayfalar yalnızca 90, 180 ya da 270 derece döndürülebilir.', 'Pages can only be turned by 90, 180 or 270 degrees.'],
  [/Width and height must be positive|width must be larger than 0/, 'Genişlik ve yükseklik sıfırdan büyük olmalı.', 'Width and height must be larger than zero.'],
  [/Watermark needs text or an image/, 'Filigran için bir yazı yazın ya da resim seçin.', 'Write a text or choose a picture for the watermark.'],
  [/Give a stamp text/, 'Damga için bir yazı yazın, hazır bir damga ya da resim seçin.', 'Write a stamp text, or choose a preset or a picture.'],
  [/No annotation #|has no area to move/, 'Bu açıklama artık yok; listeyi yenileyip yeniden deneyin.', 'That comment is no longer there; refresh the list and try again.'],
  [/No attachment named "([^"]*)"/, '“$1” adlı bir ek yok.', 'There is no attachment named “$1”.'],
  [/^No field filled:\n[\s\S]*(?:no such field|not found|no form field)/i, 'Bu belgede bu adda doldurulabilir alan yok.', 'This document has no fillable field of that name.'],
  [/^No field filled:\n?([\s\S]*)/, 'Hiçbir alan doldurulamadı. Yazdığınız değerler alanların biçimine uymuyor (tarih, sayı ya da sınır).', 'No field could be filled. The values do not fit the fields (a date, a number or a limit).'],
  [/has no form\b|no form to fill|No form fields on those pages|no fillable fields/, 'Bu belgede doldurulabilir alan yok. Form sekmesindeki “Alanları bul” ile oluşturabilir ya da Metin ekle ile üzerine yazabilirsiniz.', 'This document has no fields to fill. Make them with Find fields on the Form tab, or write on the page with Add text.'],
  [/There already is a field named "([^"]*)"/, '“$1” adlı bir alan zaten var; başka bir ad verin.', 'There already is a field named “$1”; give another name.'],
  [/No field named "([^"]*)"|No such field: (.*)/, '“$1$2” adlı bir alan yok.', 'There is no field named “$1$2”.'],
  [/None of the \d+ name\(s\)/, 'Dosyadaki adların hiçbiri bu formda yok; doğru formu mu açtınız?', 'None of the names in the file are in this form; is it the right form?'],
  [/not FDF, XFDF or JSON|FDF file could not be read|JSON file could not be read|no form data/, 'Bu dosyada okunabilir form verisi yok. FDF, XFDF, CSV ya da JSON seçin.', 'There is no form data in this file. Choose FDF, XFDF, CSV or JSON.'],
  [/not an XFDF file with comments/, 'Bu dosyada yorum yok. Yorumların dışa aktarıldığı .xfdf dosyasını seçin.', 'There are no comments in this file. Choose the .xfdf file they were exported to.'],
  [/no form fields with values to export/, 'Formda dışa aktarılacak dolu alan yok.', 'The form has no filled fields to export.'],
  [/Give a userPassword/, 'En az bir parola yazın.', 'Enter at least one password.'],
  [/is not protected: nothing to unlock/, 'Bu belgede kaldırılacak bir parola yok.', 'This document has no password to remove.'],
  [/remove the password first|Decrypt the document before signing/, 'Önce belgenin parolasını kaldırın.', 'Remove the password of the document first.'],
  [/wrong password or not a \.p12/, 'Sertifika açılamadı: parola yanlış ya da dosya .p12/.pfx değil.', 'The certificate did not open: the password is wrong, or the file is not .p12/.pfx.'],
  [/Give the certificate as path|No certificate to sign with/, 'Sertifika dosyanızı (.p12 ya da .pfx) ya da akıllı kartınızı seçin.', 'Choose your certificate file (.p12 or .pfx) or your smart card.'],
  [/certificate file has no|Could not read the certificate|signing certificate cannot be used/, 'Bu sertifika ile imza atılamıyor. İmza anahtarını da içeren .p12 ya da .pfx dosyasını seçin.', 'This certificate cannot sign. Choose the .p12 or .pfx file that also holds the key.'],
  [/The certificate expired on ([\d-]+)/, 'Sertifikanın süresi $1 tarihinde dolmuş; geçerli bir sertifika gerekiyor.', 'The certificate expired on $1; a valid one is needed.'],
  [/No signing certificate matches|matches \d+ certificates/, 'Sertifika bulunamadı. Kartın takılı olduğunu denetleyip listeyi yenileyin.', 'The certificate was not found. Check that the card is in and refresh the list.'],
  [/time-stamp/, 'Zaman damgası alınamadı. İnternet bağlantınızı ve zaman damgası sunucusu ayarını denetleyip yeniden deneyin.', 'No time-stamp was received. Check your connection and the time-stamp server setting, then try again.'],
  [/no signatures or time-stamps/, 'Belgede imza yok.', 'The document has no signatures.'],
  [/at least 4 characters/, 'Sertifika için en az 4 karakterlik bir parola yazın.', 'Choose a password of at least 4 characters.'],
  [/^ocr failed|text recognition failed|OCR is not available/i, 'Metin tanıma çalışmadı. Dil dosyası ilk kullanımda internetten iner; bağlantınızı denetleyip yeniden deneyin.', 'Text recognition did not work. Its language file is downloaded the first time; check your connection and try again.'],
  [/Image \d+ .*(?:not a supported|could not be read)|Unsupported image format|must be (?:a )?PNG or (?:a )?JPEG|TIFF|BMP/, 'Bu resim açılamadı. PNG ya da JPEG olarak kaydedip yeniden deneyin.', 'This picture could not be opened. Save it as PNG or JPEG and try again.'],
  [/picture cannot be (?:read|saved)|picture is too large or damaged/, 'Bu resim okunamadı; hasarlı ya da çok büyük olabilir.', 'This picture could not be read; it may be damaged or too large.'],
  [/No images given|needs the new picture/, 'Bir resim seçin.', 'Choose a picture.'],
  [/^convert_to_pdf failed|Not a valid \.(?:docx|xlsx|pptx)|Not an (?:EPUB|Outlook)|no readable chapters/, 'Dosya okunamadı: hasarlı ya da uzantısının söylediği türden değil.', 'The file could not be read: it is damaged, or not really of the kind its name says.'],
  [/LibreOffice/, 'LibreOffice bu bilgisayarda çalıştırılamadı. Dönüştürücü olarak UstaPDF seçeneğini kullanın.', 'LibreOffice could not be run on this computer. Choose UstaPDF as the converter.'],
  [/Unsupported file type/, 'Bu dosya türü PDF yapılamıyor. Word, Excel, PowerPoint, web sayfası, resim ya da düz metin seçin.', 'This kind of file cannot be made into a PDF. Choose Word, Excel, PowerPoint, a web page, a picture or plain text.'],
  [/already exists/, 'Bu adda bir dosya zaten var; başka bir ad verin.', 'A file with this name already exists; give another name.'],
  [/regular expression/i, 'Arama deseni geçerli değil; düz yazı olarak arayın ya da deseni sadeleştirin.', 'The search pattern is not valid; search for plain text or simplify it.'],
  [/Empty search query/, 'Aranacak yazıyı girin.', 'Enter the text to look for.'],
  [/No table of contents found|No contents lines/, 'İlk sayfalarda içindekiler listesi bulunamadı. Hangi sayfalarda olduğunu yazıp yeniden deneyin.', 'No table of contents was found in the first pages. Give the pages it is on and try again.'],
  [/no bookmarks that lead to a page/, 'Belgede sayfaya giden yer imi yok; sayfa aralıklarına göre bölün.', 'The document has no bookmarks to split at; split by page ranges.'],
  [/mode "size" needs/, 'Parçaların en çok kaç MB olacağını yazın.', 'Enter the largest size of a part in MB.'],
  [/mode "ranges" needs/, 'Sayfa aralıklarını yazın, örneğin 1-3, 4-6.', 'Enter the page ranges, for example 1-3, 4-6.'],
  [/already tagged/, 'Belgenin erişilebilirlik etiketleri zaten var. Yenilemek için “zorla” seçeneğini işaretleyin.', 'The document already has accessibility tags. Tick the force option to replace them.'],
  [/not tagged/, 'Belgenin erişilebilirlik etiketleri yok; önce otomatik etiketleyin.', 'The document has no accessibility tags; tag it automatically first.'],
  [/ICC|CMYK/, 'Bu baskı düzeyi için matbaanızın verdiği renk profili (.icc) gerekiyor. Profil yoksa PDF/X-4 seçin.', 'This print level needs the colour profile (.icc) of your print shop. Without one choose PDF/X-4.'],
  [/not available here|rendering engine|not available in this environment/, 'Bu işlem burada yapılamıyor; masaüstü programında deneyin.', 'This cannot be done here; try the desktop program.'],
  [/Nothing to (?:change|redact)|No rectangles to mark|No shapes to draw|Give query, or page/, 'Yapılacak bir değişiklik seçilmedi.', 'No change was chosen.'],
  [/EBUSY|EPERM|EACCES|permission denied/i, 'Dosyaya yazılamadı: başka bir programda açık ya da salt okunur olabilir. O programı kapatıp yeniden deneyin ya da başka bir yere kaydedin.', 'The file could not be written: it may be open in another program or read-only. Close it there and try again, or save somewhere else.'],
  [/ENOSPC/, 'Diskte yer kalmadı.', 'The disk is full.'],
  [/ENOENT/, 'Dosya bulunamadı; taşınmış, silinmiş ya da adı değişmiş olabilir.', 'The file was not found; it may have been moved, deleted or renamed.'],
  [/memory|allocation failed|Invalid array length/i, 'Belge bu iş için çok büyük. Daha az sayfayla deneyin.', 'The document is too large for this. Try fewer pages.'],
  [/ERR_INTERNET|ERR_NAME|ENOTFOUND|Failed to fetch|fetch failed|HTTP \d|timed out|took too long|no network/i, 'İnternetten yanıt alınamadı. Bağlantınızı denetleyip biraz sonra yeniden deneyin.', 'There was no answer from the internet. Check your connection and try again a little later.'],
];

/** Why something did not work and what to do; a failed tool never changes the document, so that is said when nothing better is known. */
export function sayError(title: string, r: Said, tr: boolean, ofDocument = true): string {
  const text = r.text.replace(/^(?:Error: )?Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
  const said = pick(REFUSED, text, tr);
  if (said) return said;
  return `${title}: ${tr ? 'yapılamadı.' : 'this did not work.'}${ofDocument ? (tr ? ' Belgeniz değişmedi.' : ' Your document is unchanged.') : ''}`;
}
/** True when the user gave up themselves: nothing went wrong. */
export const gaveUp = (r: Said): boolean => /Kaydetme iptal edildi|Saving was cancelled/.test(r.text);

const DONE: Line[] = [
  [/^Nothing matched/, 'Eşleşen yazı yok; belge değişmedi.', 'Nothing matched; the document is unchanged.'],
  [/^No empty boxes, check boxes or blanks found/, 'Doldurulacak kutu bulunamadı. Yazıyı Metin ekle ile sayfanın üzerine yazabilirsiniz.', 'No boxes to fill were found. You can write on the page with Add text.'],
  [/^Nothing to fix/, 'Metin zaten doğru; belge değişmedi.', 'The text is already fine; the document is unchanged.'],
  [/^No hidden data found/, 'Gizli veri bulunamadı.', 'No hidden data was found.'],
  [/^Merged /, 'Belgeler birleştirildi ve yeni sekmede açıldı. Saklamak için Kaydet\'e basın.', 'The documents were merged and opened in a new tab. Press Save to keep it.'],
  [/^Extracted /, 'Seçilen sayfalar yeni sekmede ayrı bir belge olarak açıldı. Saklamak için Kaydet\'e basın.', 'The chosen pages opened in a new tab as their own document. Press Save to keep it.'],
  [/^Split .* into (\d+) part/, 'Belge $1 parçaya bölündü; her biri ayrı sekmede. Her birini ayrıca kaydedin.', 'The document was split into $1 parts, each in its own tab. Save each of them.'],
  [/^✓? ?Replaced (\d+)/, '$1 yerde değiştirildi.', 'Replaced in $1 place(s).'],
  [/^✓ redact (\d+) area/, '$1 alan karartıldı. Dosyayı kaydettikten sonra geri alınamaz.', '$1 area(s) redacted. Once the file is saved this cannot be undone.'],
  [/^✓ crop pages[\s\S]*only hidden/, 'Sayfalar kırpıldı. Kesilen bölüm yalnızca gizlidir, dosyada durur; tamamen silmek için Kırp aracında “Dışarıda kalanı sil” seçeneğini işaretleyin.', 'The pages were cropped. What was cut off is only hidden and still in the file; to delete it, tick “Delete what is outside” in the Crop tool.'],
  [/^✓ insert /, 'Sayfalar eklendi.', 'The pages were inserted.'],
  [/^✓ set metadata/, 'Belge bilgileri değişti.', 'The document details were changed.'],
  [/^✓ tab order/, 'Alanlar arasındaki geçiş sırası ayarlandı.', 'The tab order was set.'],
  [/^✓ Fix garbled text/, 'Metin düzeltildi; artık doğru kopyalanır ve aranır.', 'The text was fixed; it now copies and searches correctly.'],
  [/^Wrote the values of (\d+) field/, '$1 alanın değeri dosyaya yazıldı.', 'The values of $1 field(s) were written to the file.'],
  [/^✓ removed 0 annotation/, 'Silinecek açıklama bulunamadı.', 'There were no comments to remove.'],
  [/^✓ removed (\d+) annotation/, '$1 açıklama silindi.', '$1 comment(s) removed.'],
];

/** One sentence for something that worked, with what the user must know about it; undefined: nothing special to say. */
export function sayDone(tool: string, r: Said, tr: boolean): string | undefined {
  const d = (r.data ?? {}) as Record<string, any>, L = (a: string, b: string) => (tr ? a : b);
  if (tool === 'fill_form' && Array.isArray(d.filled)) {
    const names = (d.errors as string[]).map((e) => /^"?([^":]+)/.exec(e)?.[1]?.trim()).filter(Boolean).slice(0, 5).join(', ');
    return d.errors.length ? L(`${d.filled.length} alan dolduruldu, ${d.errors.length} alan doldurulamadı: ${names}. Değer alanın biçimine uymuyor olabilir.`, `${d.filled.length} field(s) filled, ${d.errors.length} could not be filled: ${names}. The value may not fit the field.`) : L(`${d.filled.length} alan dolduruldu.`, `${d.filled.length} field(s) filled.`);
  }
  if (tool === 'encrypt_pdf') return L('Parolalı kopya yeni sekmede açıldı. Saklamak için o sekmede Kaydet\'e basın; ilk belge parolasız kalır.', 'A password-protected copy opened in a new tab. Press Save there to keep it; the first document stays without a password.');
  if (tool === 'flatten' && typeof d.flattened === 'number') {
    const left = Object.values((d.left ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);
    return `${d.flattened ? L(`${d.flattened} öğe sayfaya işlendi.`, `${d.flattened} item(s) are now part of the page.`) : L('Sayfaya işlenecek bir öğe bulunamadı.', 'There was nothing to make part of the page.')}${left ? L(` ⚠ ${left} öğe işlenemedi ve hâlâ düzenlenebilir.`, ` ⚠ ${left} item(s) could not be drawn and can still be edited.`) : ''}`;
  }
  if (tool === 'ocr' && Array.isArray(d.pages)) {
    const unread = d.pages.filter((p: { unread?: boolean }) => p.unread).map((p: { page: number }) => p.page);
    if (unread.length) return L(`Sayfa ${unread.slice(0, 12).join(', ')}: yazı bu dillerde okunamadı, sayfa olduğu gibi bırakıldı. Başka bir alfabeyse “Dil” alanına kodunu yazıp yeniden deneyin (Arapça: ara, Rusça: rus, Yunanca: ell).`, `Page ${unread.slice(0, 12).join(', ')}: the writing could not be read in these languages and the page was left as it is. If it is in another alphabet, give its code under “Language” and try again (Arabic: ara, Russian: rus, Greek: ell).`);
    const read = d.pages.filter((p: { skipped?: string }) => !p.skipped), words = read.reduce((n: number, p: { words: number }) => n + p.words, 0);
    if (!read.length) return L('Bu sayfalarda zaten metin var; belge değişmedi. Yine de okutmak için “zorla” seçeneğini işaretleyin.', 'These pages already have text; nothing was read. Tick the force option to read them anyway.');
    return words ? L(`${read.length} sayfada ${words} sözcük tanındı; artık aranabilir ve kopyalanabilir.`, `${words} words were read on ${read.length} page(s); they can now be searched and copied.`) : L('Sayfalarda okunabilir yazı bulunamadı.', 'No readable text was found on the pages.');
  }
  let s = pick(DONE, r.text, tr);
  if (tool === 'redact' && s && !d.preview) {
    if (d.touching) s += L(` ⚠ ${d.touching} yerde alanın kenarında yazı kalmış olabilir; kaydetmeden önce sayfa ${(d.pages ?? []).slice(0, 12).join(', ')} üzerinde denetleyin.`, ` ⚠ In ${d.touching} place(s) text may remain at the edge; check page(s) ${(d.pages ?? []).slice(0, 12).join(', ')} before saving.`);
    if (d.pictures?.length) s += L(` ${d.pictures.length} sayfa resme dönüştü; aranabilir kalması için metin tanıma çalıştırın.`, ` ${d.pictures.length} page(s) became pictures; run text recognition to keep them searchable.`);
  }
  if (tool === 'redact' && s) {
    const list = (v: unknown) => (Array.isArray(v) ? v as number[] : []).slice(0, 12).join(', ');
    if (!d.preview && !d.redacted && d.elsewhere?.length) s = L('Yazı sayfalarda yok; yorum, form alanı, yer imi gibi sayfa dışındaki yerlerden silindi.', 'The text is not on the pages; it was removed from places beside them: comments, form fields, bookmarks and the like.');
    else if (!d.preview && d.elsewhere?.length) s += L(` Sayfa dışındaki ${d.elsewhere.length} yerden de silindi (yorum, form alanı, yer imi gibi).`, ` It was also removed from ${d.elsewhere.length} place(s) beside the pages (comments, form fields, bookmarks and the like).`);
    if (list(d.unseen?.scans)) s += L(` ⚠ Sayfa ${list(d.unseen.scans)} taranmış, yazısı okunamadığı için aranmadı: önce metin tanıma çalıştırın.`, ` ⚠ Page(s) ${list(d.unseen.scans)} are scans whose text could not be searched: run text recognition first.`);
    if (list(d.unseen?.cropped)) s += L(` ⚠ Sayfa ${list(d.unseen.cropped)} kırpılmış; görünmeyen bölümünde yazı var ve aranmadı.`, ` ⚠ Page(s) ${list(d.unseen.cropped)} are cropped; there is text in the hidden part, and it was not searched.`);
    const pics = [...new Set((d.unseen?.pictures as { page: number }[] | undefined ?? []).map((p) => p.page))];
    if (pics.length) s += L(` ⚠ Sayfa ${list(pics)} üzerinde resim var; içindeki yazı (örneğin kimlik fotokopisi) aranmadı. Gerekirse Karart aracıyla üzerini çizin.`, ` ⚠ There are pictures on page(s) ${list(pics)}; writing inside them (such as a copied identity card) was not searched. Draw over them with the Redact tool if needed.`);
  }
  if (tool === 'sanitize' && Array.isArray(d.removed)) s = d.removed.length ? L('Gizli veriler temizlendi.', 'Hidden data was removed.') : L('Temizlenecek gizli veri bulunamadı.', 'There was no hidden data to remove.');
  return s;
}

const NOTES: Line[] = [
  [/^(\d+) formula\(s\) are pictures, to look as on the page/, '$1 formül, sayfadaki gibi görünsün diye resim olarak kondu. Denklem olarak düzenlemek için “kolay düzenleme” seçeneğiyle dönüştürün.', '$1 formula(s) are pictures, so that they look as on the page. Convert for easy editing to get equations.'],
  [/^(\d+) formula\(s\) could not be read with certainty/, '$1 formül kesin okunamadığı için yanlış yazmaktansa resim olarak bırakıldı.', '$1 formula(s) could not be read with certainty; they were kept as pictures rather than written wrongly.'],
  [/^(\d+) figure\(s\) are pictures with their own lettering/, '$1 şekil, içindeki yazılarla birlikte tek resim olarak kondu.', '$1 figure(s) were kept as one picture each, with the lettering in them.'],
  [/^(\d+) scanned page\(s\)/, '$1 taranmış sayfanın resmi değil, tanınan yazısı kondu.', 'Of $1 scanned page(s) the recognised text was written, not the picture.'],
  [/^(\d+) picture\(s\) were left out/, '$1 resim, sayısı ya da boyutu çok büyük olduğu için konmadı.', '$1 picture(s) were left out: there are too many, or they are too large.'],
];
/** A remark on a conversion, in the user's words; one that is not known here stays as it is. */
export const sayNote = (text: string, tr: boolean): string => pick(NOTES, text, tr) ?? text;

/** The signatures of a document in plain words. */
export function saySignatures(data: unknown, tr: boolean): string | undefined {
  const list = (data as { signatures?: any[] } | undefined)?.signatures, L = (a: string, b: string) => (tr ? a : b);
  if (!Array.isArray(list)) return undefined;
  if (!list.length) return L('Bu belgede dijital imza yok.', 'This document has no digital signatures.');
  return list.map((s) => {
    const stamp = s.kind === 'timestamp';
    const head = s.intact ? L(`✓ ${stamp ? 'Zaman damgası' : 'İmza'} bozulmamış`, `✓ The ${stamp ? 'time-stamp' : 'signature'} is intact`)
      : s.uncheckable ? L(`? ${stamp ? 'Zaman damgası' : 'İmza'} denetlenemedi: UstaPDF bu imza türünü ya da sertifikasını okuyamıyor. Bozuk olduğu anlamına gelmez`, `? The ${stamp ? 'time-stamp' : 'signature'} could not be checked: UstaPDF cannot read this kind of signature or its certificate. This does not mean it is broken`)
      : L(`✗ ${stamp ? 'Zaman damgası' : 'İmza'} GEÇERSİZ: imzalanan içerik değiştirilmiş ya da imza bozuk`, `✗ The ${stamp ? 'time-stamp' : 'signature'} is NOT valid: the signed content was changed or the signature is broken`);
    const known = s.chain?.trusted ? L('✓ İmzalayanın sertifikası güvenilen bir kuruluşa dayanıyor', '✓ The certificate leads to a trusted authority') : L('⚠ İmzalayanın kimliği doğrulanamadı: sertifikası güvenilen bir kuruluşa dayanmıyor ya da denetlenemedi', '⚠ The signer could not be confirmed: the certificate does not lead to a trusted authority, or could not be checked');
    return [head, known, s.removed && L('⚠ İmza sonradan belgeden kaldırılmış', '⚠ The signature was removed from the document later'), `${stamp ? L('Damgalayan', 'Authority') : L('İmzalayan', 'Signer')}: ${s.signer ?? L('bilinmiyor', 'unknown')}`, s.signedAt && `${L('Zaman', 'Time')}: ${s.signedAt}`,
      s.coversWholeDocument ? L('İmzadan sonra belge değişmemiş', 'The document was not changed after it') : s.laterChangesAreValidationData ? L('Sonradan yalnızca imza ya da doğrulama verisi eklenmiş', 'Only signatures or validation data were added later') : L('⚠ İmzadan sonra belgeye ekleme yapılmış', '⚠ The document was changed after it')].filter(Boolean).join('\n   ');
  }).join('\n\n');
}

/** What check_quantum_readiness found, in plain words. */
export function sayQuantum(data: unknown, tr: boolean): string | undefined {
  const r = data as { items?: { what: string; name?: string; method: string; standing: string }[]; overall?: string } | undefined;
  if (!r?.overall || !Array.isArray(r.items)) return undefined;
  const L = (a: string, b: string) => (tr ? a : b);
  if (!r.items.length) return L('Bu belgede imza ya da şifreleme yok; kuantum bilgisayarların etkileyeceği bir koruma bulunmuyor.', 'This document has no signature and no encryption, so there is nothing a quantum computer could break.');
  const head: Record<string, string> = {
    resistant: L('✓ Belgenin korumaları bilinen kuantum saldırılarına dayanıklı.', '✓ The protections of this document withstand known quantum attacks.'),
    'not resistant': L('⚠ Belgenin bazı korumaları ileride güçlü bir kuantum bilgisayarla aşılabilir. Bugün bu yöntemleri kırdığı bilinen bir saldırı yok. (İmzanın geçerli olup olmadığına “İmzaları doğrula” bakar.)', '⚠ A large quantum computer could break some protections of this document in the future. No published attack breaks these methods today. (“Verify signatures” says whether a signature is valid.)'),
    outdated: L('✗ Belgenin bazı korumaları bugün için bile zayıf.', '✗ Some protections of this document are too weak already today.'),
    unknown: L('? Belgede UstaPDF\'in tanımadığı bir koruma yöntemi var.', '? This document uses a protection UstaPDF does not know.'),
  };
  const what: Record<string, string> = { signature: L('İmza', 'Signature'), 'certificate authority': L('Sertifika kuruluşu', 'Certificate authority'), 'time-stamp': L('Zaman damgası', 'Time-stamp'), encryption: L('Şifreleme', 'Encryption') };
  const stand: Record<string, string> = { resistant: L('dayanıklı', 'withstands it'), 'not resistant': L('dayanıklı değil', 'does not withstand it'), outdated: L('bugün bile zayıf', 'too weak already today'), unknown: L('bilinmiyor', 'unknown') };
  const method = (m: string) => (tr ? m.replace('password (as UstaPDF saves it)', 'parola (UstaPDF böyle kaydeder)').replace('opened with a certificate', 'sertifikayla açılıyor').replace('password', 'parola').replace(/(\d+) bits/, '$1 bit').replace('unknown key', 'bilinmeyen anahtar').replace(/^an unknown method/, 'bilinmeyen yöntem') : m);
  const signed = r.items.some((i) => i.what !== 'encryption' && i.standing !== 'resistant'), enc = r.items.find((i) => i.what === 'encryption');
  return [head[r.overall] ?? '', ...r.items.map((i) => `• ${what[i.what] ?? i.what}${i.name ? ` (${i.name})` : ''}: ${method(i.method)}, ${stand[i.standing] ?? i.standing}`),
    r.items.some((i) => /P-256$|^Ed25519/.test(i.method)) && L('NIST, P-256 ve Ed25519 yöntemlerinden şimdiden geçilmesini öneriyor; 2027 sonrasında yeni imzalarda kullanılmalarına izin vermeyecek.', 'NIST advises moving off P-256 and Ed25519 now and disallows them for new signatures after 2027.'),
    signed && L('Uzun yıllar saklanacak imzalı belgelere güvenilir bir zaman damgası ekleyin; kuantuma dayanıklı damgalar yaygınlaşınca yenileyin.', 'Add a trusted time-stamp to signed documents that are kept for many years, and renew it once quantum-safe ones are offered.'),
    enc?.standing === 'resistant' && L('Şifreleme yöntemi sağlam; zayıf nokta parolanın kendisi. Uzun ve başka yerde kullanılmayan bir parola seçin.', 'The encryption holds; the password is the weak point. Use a long one that is not used elsewhere.'),
    enc && enc.standing !== 'resistant' && enc.standing !== 'unknown' && L('Belgeyi uzun bir parolayla yeniden koruyun (AES-256).', 'Protect the document again with a long password (AES-256).')].filter(Boolean).join('\n');
}
