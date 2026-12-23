# Kabul denemesi: UYAP, e-Devlet, KEP, e-Arşiv

UstaPDF'in ürettiği PDF/A dosyaları veraPDF ile denetlenir. veraPDF'in "uygun" demesi, bir kurumun sisteminin dosyayı kabul edeceği anlamına gelmez: her sistemin kendi denetimi, boyut sınırı ve imza kuralı vardır. Hangi sistemin neyi kabul ettiği bugüne kadar **denenmedi**. Bu sayfa denemeyi kolaylaştırmak içindir ([kayıt #11](https://github.com/ustapdf/ustapdf/issues/11)).

## Deneme belgeleri

[`docs/acceptance`](acceptance/) klasöründe beş dosya vardır. Gerçek bilgi içermezler; içlerinde Türkçe harfler, bir tablo ve bir liste bulunur.

| Dosya | Neyi dener |
|---|---|
| `ustapdf-pdfa-2b-metin.pdf` | En yaygın düzey (PDF/A-2b), düz metin belgesi |
| `ustapdf-pdfa-2u-metin.pdf` | PDF/A-2u (metnin Unicode karşılığı zorunlu) |
| `ustapdf-pdfa-3b-ekli.pdf` | PDF/A-3b, içinde bir ek dosya |
| `ustapdf-pdfa-2b-tarama.pdf` | Taranmış sayfa ve üzerinde tanınmış (aranabilir) metin katmanı |
| `ustapdf-pdfa-2b-imzali-TEST.pdf` | PAdES imzalı PDF/A. Sertifika **deneme sertifikasıdır** (kendinden imzalı): imzayı zorunlu tutan bir sistem bu dosyayı "imza güvenilir değil" diye reddedebilir; bu beklenen bir sonuçtur ve yine de yazılmaya değer |

## Nasıl denenir

1. Dosyayı indirin ve değiştirmeden yükleyin. Başka bir programla açıp kaydetmek dosyayı değiştirir.
2. Yüklemeyi, sonucu görmenize yetecek yere kadar götürün; **gerçek bir başvuruyu ya da gönderimi tamamlamayın**. Çoğu sistem dosyayı seçtiğiniz anda denetler ve sonucu gösterir; gönder düğmesine basmak gerekmez.
3. Kendi belgenizle denemek isterseniz: UstaPDF'te **Dönüştür → PDF/A yap**, ardından **PDF/A denetle**. Kişisel bilgi içeren belgeyi kayda eklemeyin; sonucu yazmanız yeter.

## Sonucu bildirme

[Kayıt #11](https://github.com/ustapdf/ustapdf/issues/11) altına şunları yazın:

- Sistem ve ekran (ör. "UYAP Avukat Portal, evrak gönderme")
- Dosyanın adı (yukarıdaki tablodan) ya da kendi belgenizse PDF/A düzeyi
- Sonuç: kabul edildi / reddedildi; reddedildiyse **hata iletisinin tam metni**
- Tarih ve UstaPDF sürümü (Yardım → Hakkında)

Kabul edilen ve reddedilen her birleşim bu sayfaya tablo olarak eklenecektir.

## Bilinenler

Henüz sonuç yok.
