# Kabul denemesi belgeleri

UstaPDF'in ürettiği PDF/A dosyaları. Gerçek bilgi içermezler. Her biri yazılmadan önce veraPDF ile denetlendi (`check_pdfa`).

| Dosya | Ne | veraPDF | Boyut |
|---|---|---|---|
| `ustapdf-pdfa-2b-metin.pdf` | PDF/A-2b · metin, tablo, liste | uygun | 15 KB |
| `ustapdf-pdfa-2u-metin.pdf` | PDF/A-2u · aynı belge | uygun | 15 KB |
| `ustapdf-pdfa-3b-ekli.pdf` | PDF/A-3b · içinde bir ek dosya (ek.txt) | uygun | 15 KB |
| `ustapdf-pdfa-2b-tarama.pdf` | PDF/A-2b · taranmış sayfa (resim) ve tanınmış görünmez metin katmanı | uygun | 90 KB |
| `ustapdf-pdfa-2b-imzali-TEST.pdf` | PDF/A-2b · PAdES imzalı. **Deneme sertifikası** (kendinden imzalı, nitelikli değil): imzanın biçimi denenir, imza güvenilir sayılmaz | uygun | 50 KB |

Nasıl kullanılacağı: [docs/ACCEPTANCE.md](../ACCEPTANCE.md). Yeniden üretmek için: `cd packages/mcp && npx tsx test/acceptance.ts`.
