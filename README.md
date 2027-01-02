# UstaPDF

**Yapay zekâ uyumlu, açık kaynak PDF editörü ve gelişmiş bir MCP sunucusu.**
*AI-native, open-source PDF editor with an advanced MCP server. (English summary below.)*

UstaPDF üç parçadan oluşur. Üçü de aynı PDF motorunu kullanır:

| Parça | Ne işe yarar |
|---|---|
| `packages/core` | PDF motoru: 133 araç, ortak araç kaydı (zod şemaları), geri alma/yineleme |
| `packages/mcp` | MCP sunucusu: Claude Desktop, Claude Code ve MCP destekleyen her istemci için |
| `apps/editor` | Editör: tarayıcıda veya masaüstü uygulaması (Electron) olarak çalışır, içinde yapay zekâ asistanı vardır |

Dosyalar bilgisayarınızdan çıkmaz. PDF işlemleri yerelde yapılır. İnternete yalnızca şu durumlarda çıkılır:

- **Yapay zekâ asistanı:** editördeki asistanı kullandığınızda, istediğiniz bilgiler seçtiğiniz sağlayıcıya (Anthropic, OpenAI, Google Gemini) gönderilir. Bu bilgisayarda çalışan bir model (Ollama, LM Studio) seçerseniz dışarı çıkmaz.
- **Zaman damgası ve LTV:** belgenin yalnızca özeti (hash) zaman damgası sunucusuna gider. Sertifika iptal bilgisi (OCSP/CRL) sertifikada yazan adreslerden indirilir.
- **veraPDF kurulumu:** ilk kullanımda bir kez indirilir (aşağıya bakın).

Ayrıntılı gizlilik metni: [PRIVACY.md](PRIVACY.md).

## Özellikler

- **Sayfalar:** birleştirme, bölme, ayıklama, silme, döndürme, sıralama (sürükle-bırak), çoğaltma, boş sayfa ekleme, başka PDF ekleme, kırpma, sayfa boyutu değiştirme, N-up, kitapçık dizimi (tel dikiş baskı için), başka bir PDF'i sayfaların üstüne ya da altına bindirme (antet, form arka planı), boş sayfaları bulup silme, taranmış sayfaları OCR ile otomatik düz çevirme
- **İçerik:**
  - Metin ekleme (Türkçe dahil tüm Unicode karakterler; gerekli fontlar gömülür)
  - Resim ve imza ekleme; imza ekranda çizilebilir
  - Şekiller ve serbest çizim
  - Filigran, üst/alt bilgi, Bates numarası, sayfa numarası, damga
  - Beyazlatma
  - **Metni yerinde değiştirme:** eski karakterler sayfa içeriğinden gerçekten çıkarılır. Yeni metin aynı yere benzer font, boyut ve renkte yazılır; satırın geri kalanı yeni metnin uzunluğuna göre kayar. Satır sütuna sığmazsa önce kelime aralıkları biraz daraltılır, gerekirse yeni metin hafifçe küçültülür. Metin çıkarıldığında okuma sırası korunur. Form nesnesi (XObject) ya da Type3 font içindeki metin düzenlenemez; bunlar arka plan rengiyle örtülür. `secure` seçeneği sayfayı resme çevirerek eski metni kesin olarak yok eder.
  - Vektör QR kod
- **Sesli okuma:** Görünüm sekmesindeki "Sesli oku" belgeyi görünen sayfadan başlayarak okur; okunan cümle sayfada işaretlenir. Bilgisayarın kendi sesleri kullanılır, belge dışarı gönderilmez. Duraklatma, cümle cümle ileri ve geri gitme, hız ve ses seçimi vardır; belgenin dilinde ses kurulu değilse bu söylenir.
- **Açıklamalar:** vurgulama, altını çizme, üstünü çizme, yapışkan not, düzenlenebilir metin kutusu, bağlantı; açıklamaları listeleme, silme ve düzleştirme
- **Formlar:** alanları listeleme, doldurma (Türkçe karakterli değerler dahil), editörde sayfanın üzerinde doğrudan doldurma, düz (basılı tarzdaki) formları Acrobat'taki "Formu hazırla" gibi doldurulabilir yapma (boş kutular, onay kutuları ve boşluklar bulunur, etiketleriyle adlandırılır; taranmış formlarda etiketler OCR ile okunur), sayfaya fareyle alan çizme (çizilen kutu sayfadaki hücreye oturur), yeni alan oluşturma (metin, onay kutusu, açılır liste, liste, radyo düğmesi), düzleştirme
  - Acrobat'ta formu hazırlayanın seçtiği hazır seçenekler, belgedeki betik çalıştırılmadan uygulanır: sayı, yüzde, tarih, saat ve özel biçimler (posta kodu, telefon, kimlik numarası, serbest maske), değer aralığı denetimi, hesaplamalar (toplam, çarpım, ortalama, en küçük, en büyük ve basit alan gösterimiyle yazılmış formüller, formun hesaplama sırasıyla). Bunların dışındaki özel betikler listelenir ama çalıştırılmaz.
- **Güvenlik:**
  - **Gerçek karartma:** altındaki metin ve görüntü yok edilir. Kişi adları her yazılışıyla bulunur; aynı sözler yorumlardan, form alanlarından, yer imlerinden ve bağlantılardan da silinir. Taranmış, yani okunamayan sayfalar bildirilir.
  - Kişisel veri bulma: e-posta, telefon, TCKN (sağlama kontrollü), IBAN (mod-97), kredi kartı (Luhn), IP adresi, tarih
  - AES-256 şifreleme ve şifre kaldırma
  - **Kısıtlı PDF'ler:** yazarının izin verdiği işlemler (form doldurma, yorum ekleme, sayfa döndürme ve sıralama, içerik değiştirme; hangisine izin verildiyse) sahip parolası olmadan yapılır ve kaydedilen dosya aynı korumayla, aynı izinlerle kalır. İzin verilmeyen işlemler nedeni söylenerek reddedilir; korumayı yalnızca sahip parolası kaldırır.
  - **Dijital imza (PAdES):** .p12/.pfx sertifikasıyla imzalar (ETSI.CAdES.detached, SHA-256, signing-certificate-v2); eski okuyucular için adbe.pkcs7.detached seçeneği de vardır. İmzalar Acrobat'ta okunur.
    - Görünür imza kutusu eklenebilir: ad, tarih, gerekçe, el yazısı imza resmi.
    - İkinci imza artımlı güncelleme olarak eklenir; ilk imza geçerli kalır.
  - **Zaman damgası (RFC 3161):** imzaya güvenilir zaman damgası eklenir (PAdES B-T). `timestamp_pdf` ile sertifikasız belge zaman damgası da eklenebilir. Varsayılan sunucu DigiCert'tir; `tsaUrl` ile başka bir sunucu seçilebilir.
  - **Uzun süreli doğrulama (LTV, PAdES B-LT/B-LTA):** `add_ltv` sertifika zincirini ve iptal bilgisini (OCSP/CRL) belgenin DSS bölümüne gömer (VRI dahil). İsteğe bağlı olarak arkasından belge zaman damgası ekler.
  - **İmza doğrulama:**
    - İmzalayan, sertifika ve imza zamanı
    - RSA (PSS dahil), ECDSA (P-256/384/521 ve brainpool) ve Ed25519 anahtarları; Kamu SM'nin Mayıs 2025'ten beri verdiği EC384 e-imzalar da bunların içindedir
    - Kuantuma dayanıklı imzalar: ML-DSA (FIPS 204) ve SLH-DSA (FIPS 205); sertifika zinciri, iptal kaydı ve zaman damgası da bu yöntemlerle olabilir. PDF standardı bunları henüz tanımlamadığı için CMS kurallarına (RFC 9882, RFC 9814) göre denetlenir
    - Tanınmayan bir yöntemle atılmış imza için "bozuk" değil "denetlenemedi" denir
    - Zaman damgasının geçerliliği ve hangi sunucudan geldiği
    - LTV verisinin bulunup bulunmadığı
    - Sonraki revizyonlar: yalnızca doğrulama verisi mi eklenmiş, yoksa içerik mi değişmiş?
  - **Kuantum hazırlığı raporu:** `check_quantum_readiness` belgedeki imza, sertifika, zaman damgası ve şifreleme yöntemlerini listeler; hangilerinin ileride bir kuantum bilgisayarla aşılabileceğini ve ne yapılabileceğini söyler. UstaPDF kuantuma dayanıklı imzaları doğrular ama henüz atmaz.
  - Test ve kurum içi kullanım için kendinden imzalı sertifika oluşturma
  - Belgedeki JavaScript'i ve riskli eylemleri (dosya çalıştırma, form gönderme) yerleri ve tetikleyicileriyle listeleme
  - Temizleme: meta veri, JavaScript ve gömülü dosyalar
- **Dönüştürme:**
  - Metin veya Markdown'dan PDF (başlık, liste, alıntı ve tablo)
  - **Resimlerden PDF:** PNG, JPEG, TIFF (çok sayfalı; faks/CCITT ve JPEG sıkıştırmalı TIFF'ler yeniden sıkıştırılmadan gömülür), BMP, WEBP, GIF. Dosyanın kendi çözünürlüğü kullanılır: 300 dpi bir tarama gerçek kâğıt boyutunda çıkar.
  - Sayfaları resim (PNG, JPEG, WEBP, çok sayfalı TIFF) ya da metin olarak dışa aktarma
  - Tek sayfada birlikte taranmış fotoğrafları bulup ayırma ve eğikliklerini düzeltme
  - Gri ton, renkleri ters çevirme, parlaklık (metin seçilebilir kalır) ve kontrast
  - **Bozuk PDF onarma:** bozuk çapraz başvuru tablosu, yarım inmiş dosya, kayıp katalog ya da sayfa ağacı; neyin kurtarıldığı ve neyin kaybolduğu raporlanır
  - Belgenin içeriğinden dosya adı önerme (örn. `2026-12-19 Kira Sözleşmesi.pdf`)
  - OCR (tesseract.js; taranmış sayfalara görünmez metin katmanı ekler). "Düzenlenebilir" seçeneğinde tanınan sözcükler gerçek metne dönüşür ve sayfanın yazısına en yakın gömülü yazı tipiyle yazılır: serifsiz, serifli ya da eş aralıklı; sayfada kalın ve eğik olan satırlar kalın ve eğik.
  - **Dönüştürme raporu:** PDF başka bir biçime çevrildikten sonra kaynaktaki sözcüklerin kaçının sonuç dosyasında bulunduğu sayfa sayfa sayılır; eksik kalan ya da metni olmayan (taranmış) sayfalar adlarıyla gösterilir ve tıklanınca o sayfaya gidilir. Yazılan başlık, paragraf, liste maddesi ve tablo sayısı da raporda yer alır; rapor kopyalanabilir.
  - **Bozuk metni düzeltme:** sayfada doğru görünen ama kopyalanınca anlamsız çıkan metin (karakter tablosu olmayan yazı tipleri; IBM EBCDIC banka ekstreleri gibi). Her kodun hangi harf olduğu OCR ile sayfadan öğrenilir ve yazı tipine eklenir; sayfanın görünümü değişmez. Böyle bir belge açılınca editör düzeltmeyi önerir. Harflerin arasına yanlışlıkla giren boşluklar da kopyalanmaz.
  - Kayıpsız optimizasyon ve rasterleştirerek sıkıştırma
  - **PowerPoint'e aktarma:** her sayfa bir slayt olur. Sayfa, metni çıkarılmış hâliyle resim olarak slayta konur; metin aynı yer, boyut, yazı tipi ve renkte düzenlenebilir metin kutuları olarak üstüne gelir (`slides: "image"` ile yalnızca resim).
  - **PDF/X (baskı):** X-4 renkleri ve saydamlığı olduğu gibi bırakır; eksik yazı tiplerini gömer, kırpma ve taşma payı kutularını, baskı koşulunu (matbaanın ICC profili, örn. FOGRA39) ve sürüm bilgisini ekler. X-1a için içerik zaten CMYK ve saydamlıksız olmalıdır: UstaPDF bunu denetler ama renk dönüştürmez. Ücretsiz bir PDF/X doğrulayıcı olmadığından baskıdan önce ön kontrol (preflight) yapılmalıdır.
  - **Office'ten PDF:** Word (.docx), Excel (.xlsx, .csv), PowerPoint (.pptx), HTML ve Markdown. E-posta (.eml, Outlook .msg) başlık bilgisi ve gövdesiyle dönüştürülür; ekleri PDF eki olarak gömülür ya da (`attachments: "append"`) PDF ve resim ekleri sayfa olarak eklenir. EPUB kitaplar bölüm sırasıyla, her bölüm yeni sayfada başlayacak şekilde dönüştürülür. LibreOffice kuruluysa birebir düzen için o kullanılır ve .doc/.xls/.ppt/.odt/.rtf de dönüştürülür; kurulu değilse yerleşik dönüştürücü çalışır. Yerleşik dönüştürücü şunları çizer:
    - metin, stiller, listeler, tablolar ve resimler
    - **grafikler:** sütun, çubuk (yığılmış, %100), çizgi, alan, pasta, halka, dağılım
    - **üst ve alt bilgi:** Word'de ilk sayfa ve çift sayfalar için ayrı üst bilgi, `PAGE`/`NUMPAGES` alanları; Excel'de `&P`, `&N`, `&A`, `&D` kodları
    - **dipnotlar:** her dipnot kendi sayfasının altına yazılır; son notlar belgenin sonuna eklenir
  - **PDF'ten Office:** Word (.docx; sayfadaki yazı tipleri, renkler, hizalama, resimler, birleşik ve renkli hücreler, kenar boşluklarıyla), Excel (.xlsx; her tablo ayrı sayfa), Markdown, HTML
  - Tablo çıkarma (JSON, CSV, XLSX, Markdown)
  - Gömülü resimleri özgün çözünürlükte çıkarma (JPEG olduğu gibi, diğerleri saydamlıkla PNG)
  - **PDF/A (arşiv):** 2b, 2u, 3b, 3u. Gömülü olmayan fontların yerine serbestçe dağıtılabilen eşdeğerleri gömülür; JavaScript ve yasak eylemler kaldırılır; sRGB çıktı profili, XMP meta verisi ve dosya kimliği eklenir.
- **Belge:** meta veri, yer imleri (okuma ve yazma), gömülü dosyalar
- **Denetim:**
  - İki belgeyi metin olarak ve **görsel olarak** (piksel farkı, değişen bölgeler, fark görüntüsü) karşılaştırma
  - **PDF/A ve PDF/UA doğrulaması veraPDF ile yapılır.** veraPDF, PDF Association'ın referans doğrulayıcısıdır ve varsayılan olarak UstaPDF'e dahildir. Masaüstü uygulamasının içinde gelir; MCP sunucusu ise ilk kullanımda indirir.
  - Erişilebilirlik denetimi: etiketler, dil, başlık, alternatif metin, form açıklamaları, sekme sırası, taranmış sayfalar. Otomatik düzeltilebilen sorunlar düzeltilir.
  - **Otomatik etiketleme (`auto_tag`):** etiketsiz PDF'lere yapı ağacı kurulur. Başlıklar, paragraflar, listeler, tablolar (başlık satırı TH olarak), resimler, bağlantılar ve form alanları etiketlenir. Sayfa numaraları ve süslemeler yapay öğe (artifact) olarak işaretlenir. Dil, başlık ve sekme sırası ayarlanır, eksik fontlar gömülür ve PDF/UA-1 bildirilir. Sayfaların görünümü hiç değişmez. Resimlerin alternatif metni `set_alt_text` ile yazılır.
- **3B:** STL, OBJ, glTF/GLB, PLY ve U3D modelleri sayfaya **PDF'in kendi 3B biçimiyle (U3D)** gömülür.
  - UstaPDF editöründe döndürülebilir bir 3B görünüm olarak açılır.
  - Adobe Acrobat/Reader'da da etkileşimli 3B olarak açılır.
  - Belgedeki modeller listelenebilir ve dışa aktarılabilir.
  - Ayrıntılar için aşağıdaki [3B ve Acrobat](#3b-ve-acrobat) bölümüne bakın.
- **Otomasyon:** `run_pipeline` birden çok adımı tek seferde uygular. Bir adım başarısız olursa hiçbir değişiklik kalmaz; başarılı olursa tamamı tek adımda geri alınabilir.
- **Kayıtlı iş akışları:** Sık yapılan adımları adıyla kaydedip (`save_workflow`) herhangi bir belgeye tek seferde uygulayın (`run_workflow`). Adımlarda `{{parametre}}` yer tutucuları kullanılabilir. Editördeki **Akışlar** sekmesinde işlemleri yaparak kaydedebilir, çalıştırabilir, JSON olarak içe ve dışa aktarabilirsiniz. Masaüstü uygulaması ile MCP sunucusu aynı dosyayı paylaşır (`%APPDATA%\UstaPDF\workflows.json`, macOS'ta `~/Library/Application Support/UstaPDF`, Linux'ta `~/.config/UstaPDF`; `USTAPDF_WORKFLOWS` ile değiştirilebilir).
- **Toplu işlem:** Bir iş akışını veya adım listesini bir klasördeki ya da seçilen birçok PDF'e uygulayın (`batch_process`). Her dosya ayrı işlenir; hatalı bir dosya diğerlerini durdurmaz. Çıktılar `ustapdf-out` klasörüne ya da tek bir ZIP'e yazılır; adlar `{name}`, `{n}`, `{date}`, `{workflow}` ile belirlenir. Orijinal dosyalara ve açık belgelere dokunulmaz. Editörde akış kartındaki **Çok dosyaya uygula…** düğmesi aynı işi yapar.
- **İzlenen klasör (masaüstü):** Akışlar sekmesinde **Klasör izle…** ile bir klasör ve iş akışı seçin. Klasöre düşen her PDF, kopyalanması bitince iş akışından geçer. Sonuç çıktı klasörüne (varsayılan `ustapdf-out`) yazılır, orijinal `processed` alt klasörüne, hatalı dosyalar `failed` alt klasörüne taşınır. İzlemeler kalıcıdır ve UstaPDF açıkken çalışır.

## Kurulum

Node.js 20 veya üstü gerekir.

### Claude Desktop eklentisi (tek tıkla)

[Releases](https://github.com/ustapdf/ustapdf/releases) sayfasından işletim sisteminize uygun `.mcpb` dosyasını indirin (`win32-x64`, `darwin-arm64` gibi) ve çift tıklayın. Claude Desktop eklentiyi kurar; çalışma klasörünü ve diğer ayarları kurulum ekranından seçersiniz. Node.js kurmanız gerekmez.

### MCP sunucusu (npm ile, derleme gerekmez)

Tüm araçların bağımsız değişkenleri [docs/TOOLS.md](docs/TOOLS.md) içinde (şemalardan otomatik üretilir: `npm run docs`). Tipik iş akışları ve Cursor, VS Code, Windsurf, Claude Code kurulumları: [docs/WORKFLOWS.md](docs/WORKFLOWS.md).

**Claude Desktop:** `%APPDATA%\Claude\claude_desktop_config.json` dosyasına (macOS'ta `~/Library/Application Support/Claude/claude_desktop_config.json`) şunu ekleyin, sonra Claude Desktop'ı yeniden başlatın:

```json
{
  "mcpServers": {
    "ustapdf": {
      "command": "npx",
      "args": ["-y", "@ustapdf/mcp@latest"]
    }
  }
}
```

**Claude Code:**

```powershell
claude mcp add --scope user ustapdf -- npx -y @ustapdf/mcp@latest
```

Cursor, VS Code, Windsurf gibi diğer MCP istemcilerinde de komut aynıdır: `npx -y @ustapdf/mcp@latest`. Windows'ta bazı istemciler `npx`'i doğrudan başlatamaz; o zaman komutu `cmd`, argümanları `["/c", "npx", "-y", "@ustapdf/mcp@latest"]` yapın.

Sunucu açıldığında editör de `http://127.0.0.1:7801/` adresinde çalışır; Claude'un yaptığı değişiklikleri orada canlı görürsünüz.

### Masaüstü editör

- **Windows:** Microsoft Store'dan (yayımlandığında) ya da [Releases](https://github.com/ustapdf/ustapdf/releases) sayfasından `UstaPDF Setup <sürüm>.exe` (kurulum) veya `UstaPDF <sürüm>.exe` (taşınabilir).
- **macOS:** `.dmg`. Uygulama henüz Apple tarafından imzalanmadığı için ilk açılışta Sistem Ayarları → Gizlilik ve Güvenlik → "Yine de Aç" gerekir.
- **Linux:** `.AppImage` veya `.deb`.
- **Android (deneme aşamasında):** `.apk`, Android 8 ve sonrası. Kaynaktan derlemek için Android SDK ve JDK 21 kurulu olmalıdır: `npm run android`.

GitHub'daki Windows kurulumları şu an **imzasızdır**: Windows ilk çalıştırmada SmartScreen uyarısı gösterebilir. İndirdiğiniz dosyayı sürüm sayfasındaki `SHA256SUMS.txt` ile karşılaştırabilirsiniz; Microsoft Store sürümünü Microsoft imzalar. Durum ve ayrıntılar: [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md). *The Windows installers on GitHub are currently unsigned; verify a download against `SHA256SUMS.txt` on the release page, or use the Microsoft Store edition, which Microsoft signs.*

### Kaynaktan derleme

```powershell
git clone https://github.com/ustapdf/ustapdf.git
cd ustapdf
npm install
npm run build
```

> npm, paketlerin kurulum betiklerini onaysız çalıştırmayabilir. Masaüstü uygulaması için Electron'un kendi dosyasını indirmesi gerekir: `npm approve-scripts electron` komutunu çalıştırın (veya npm'in gösterdiği onay adımını izleyin), sonra `npm install`'ı tekrarlayın.

Kaynaktan derlenen sunucuyu kullanmak için yukarıdaki yapılandırmada `npx -y @ustapdf/mcp@latest` yerine `node <klasör>/packages/mcp/dist/cli.js` yazın.

### Yeni sürüm yayımlama (geliştiriciler için)

1. `packages/core`, `packages/mcp` ve `apps/editor` içindeki `version` alanlarını ve `server.json` dosyasını aynı sürüme getirin (`@ustapdf/mcp`'nin `@ustapdf/core` bağımlılığı da).
2. `git tag v0.6.15 && git push --tags` komutlarını çalıştırın.
3. GitHub Actions testleri çalıştırır, paketleri npm'e yayımlar ve Windows, macOS, Linux kurulumlarını bir taslak sürüme ekler. Taslağı GitHub'da gözden geçirip yayımlayın.

Taslak sürüme şunlar eklenir: Windows kurulumları, Microsoft Store paketi (`*-store-x64.appx`), macOS ve Linux kurulumları ve her platform için Claude Desktop eklentisi (`.mcpb`). Test sürümleri için `v0.1.0-beta.3` gibi bir etiket yeterlidir: aynı iş akışı Windows, macOS ve Linux kurulumlarını ve tüm `.mcpb` paketlerini bir taslak ön sürüme (pre-release) ekler; npm'e, MCP kayıt defterine ve Store'a hiçbir şey yayımlamaz. Aynı paketler yerelde de üretilebilir: `npm run mcpb` (bu bilgisayar için `.mcpb`), `npm run dist:store -w @ustapdf/editor` (Store paketi).

**Kod imzalama ve mağazalar** (bir kez yapılacak ayarlar):

- **Windows imzası:** Kurulumlar şu an imzasız üretilir. SignPath Foundation'ın ücretsiz açık kaynak programına Aralık 2026'da yapılan başvuru, projenin henüz yeterince tanınmadığı gerekçesiyle kabul edilmedi; proje büyüyünce yeniden başvurulacak. Yayın iş akışındaki imzalama adımları hazırdır: SignPath projesinde `app` (zip içindeki tüm `.exe` ve `.dll` dosyaları) ve `installers` (zip içindeki `.exe` dosyaları) adlı iki "artifact configuration" ile `release-signing` adlı imzalama politikası tanımlanıp depoya `SIGNPATH_API_TOKEN` gizli değişkeni ile `SIGNPATH_ORGANIZATION_ID` ve `SIGNPATH_PROJECT_SLUG` değişkenleri girilirse kurulumlar imzalanır. Ayrıntı: [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md).
- **Microsoft Store (ücretsiz):** [Partner Center](https://partner.microsoft.com/dashboard/apps-and-games/overview)'da bireysel geliştirici hesabı açılır ve "UstaPDF" adı ayrılır. **Product management → Product identity** sayfasındaki değerler depo değişkeni olarak girilir: `USTAPDF_STORE_IDENTITY` (Package/Identity/Name), `USTAPDF_STORE_PUBLISHER` (Package/Identity/Publisher), `USTAPDF_STORE_PUBLISHER_NAME` (Package/Properties/PublisherDisplayName). Her sürümde taslağa eklenen `*-store-x64.appx` dosyası Partner Center'a yüklenir; paketi Microsoft imzalar.

npm yayını için anahtar gerekmez: npmjs.com'da her iki paketin Settings → Trusted Publisher bölümüne GitHub Actions olarak `ustapdf/ustapdf` deposu ve `release.yml` iş akışı eklenir. İstenirse bunun yerine depoya `NPM_TOKEN` gizli değişkeni (npm erişim anahtarı) tanımlanabilir.

## MCP sunucusu

### HTTP olarak çalıştırma (Streamable HTTP)

```powershell
npm run mcp -- --http --port 7801
```

MCP adresi `http://127.0.0.1:7801/mcp`, editör adresi `http://127.0.0.1:7801/` olur.

### Seçenekler

| Seçenek | Ortam değişkeni | Açıklama |
|---|---|---|
| `--root <klasör>` | `USTAPDF_ROOT` | Göreli yolların çözüldüğü çalışma klasörü |
| `--sandbox` | `USTAPDF_SANDBOX=1` | Dosya erişimini yalnızca `--root` ile sınırlar |
| `--port <n>` | `USTAPDF_PORT` | Editör ve köprü portu (varsayılan 7801) |
| `--no-bridge` | | Canlı editör köprüsünü kapatır |
| `--tools <kategoriler>` | `USTAPDF_TOOLS` | Yalnızca bazı araç gruplarını yükler, örn. `pages,content,annotate`. `core`: günlük işler için 23 araç; ötekiler gerektiğinde `more_tools` ile bulunup `run_tool` ile çalıştırılır (yapay zekânın her konuşmada okuduğu liste yaklaşık altıda birine iner) |
| | `USTAPDF_SOFFICE` | LibreOffice'in `soffice` yolu (standart konumlarda kendiliğinden bulunur) |
| `--setup` | | veraPDF'i ve gerekirse Java'yı hemen kurar, sonra çıkar |
| | `USTAPDF_VERAPDF`, `USTAPDF_JAVA` | Kendi veraPDF `cli.jar` dosyanız ve `java` yolu |
| | `USTAPDF_CACHE` | Otomatik kurulum klasörü (varsayılan `~/.ustapdf`) |
| | `USTAPDF_OFFLINE=1` | Hiçbir şey indirmez; veraPDF yoksa yerleşik denetim kullanılır |
| | `USTAPDF_TSA_URL`, `USTAPDF_TSA_USER`, `USTAPDF_TSA_PASSWORD` | Kendi zaman damgası sunucunuz ve girişi (HTTP basic). Masaüstünde: Koruma → **Zaman damgası sunucusu**; şifre işletim sisteminin güvenli deposunda şifreli tutulur. |
| | `USTAPDF_BACKUP=0` | `save_pdf` dosyanın üzerine yazarken `<ad>.bak.pdf` yedeğini almaz |
| | `USTAPDF_UNDO_MB` | Açık belgelerin geri alma adımlarının birlikte tutabileceği bellek, MB (varsayılan 512). Her geri alma adımı dosyanın tam bir kopyasıdır; sınır aşılınca en eski adımlar silinir (her belgenin son adımı her zaman kalır) ve sonuç bunu söyler |
| | `USTAPDF_EMBED_FONTS=1` | Yeni ve değiştirilen metinde yazı tipini her zaman gömer (standart Helvetica/Times/Courier kullanılmaz); tek çağrı için `font.embed` / `embedFont` |
| | `USTAPDF_READ_PAGES`, `USTAPDF_READ_IMAGES=0`, `USTAPDF_READ_MAX_PAGES` | Yapay zekânın okuyabileceğini sınırlar: yalnızca bu sayfalar (örn. `1-3`), sayfa görüntüsü yok, bir çağrıda en fazla N sayfa. Editörde: AI Asistan → **Yapay zekâ neyi okuyabilir?** |
| | `USTAPDF_TRUST_DIR`, `USTAPDF_TRUST_SYSTEM=1` | İmza doğrulamada güvenilen kök sertifikalar: klasördeki her `.pem/.crt/.cer` dosyası (varsayılan `~/.ustapdf/trust`). Türkiye'deki nitelikli imzalar için Kamu SM köklerini [kamusm.bilgem.tubitak.gov.tr](https://kamusm.bilgem.tubitak.gov.tr) adresinden indirip parmak izlerini oradaki değerlerle karşılaştırarak bu klasöre koyun. `USTAPDF_TRUST_SYSTEM=1` işletim sisteminin web köklerini de ekler. |
| | `USTAPDF_CERTSTORE=0` | Windows'ta akıllı kart / sistem sertifika deposuyla imzalamayı kapatır. Açıkken `list_signing_certificates` karttaki sertifikaları listeler, `sign_pdf` da `storeCertificate` ile kartla imzalar. Özel anahtar karttan çıkmaz, PIN'i Windows ya da kartın sürücüsü sorar. |
| | `USTAPDF_PKCS11_MODULE`, `USTAPDF_PKCS11_PIN`, `USTAPDF_PKCS11_SLOT`, `USTAPDF_PKCS11_TOOL` | Akıllı kartla kartın kendi PKCS#11 kitaplığı üzerinden imzalama (Linux ve macOS'ta kartla imzanın yolu; Windows'ta da kullanılabilir). `USTAPDF_PKCS11_MODULE` kart üreticisinin kitaplığının yoludur (ör. AKİS için `libakisp11.so`, OpenSC için `opensc-pkcs11.so`). İşi OpenSC'nin `pkcs11-tool` programı yapar; kurulu olmalıdır (yolu `USTAPDF_PKCS11_TOOL` ile verilebilir). PIN `USTAPDF_PKCS11_PIN` ile verilir ve programa komut satırında değil ortam değişkeniyle iletilir; yanlış PIN ikinci kez denenmez (kart kilitlenmesin diye). Birden çok kart takılıysa `USTAPDF_PKCS11_SLOT` yuva sırasını seçer. Özel anahtar karttan çıkmaz. Yazılım belirteciyle (SoftHSM) denendi; gerçek kartla denenmedi. RSA ve ECDSA (P-256, P-384, P-521) anahtarlar; masaüstü uygulamasında henüz yok (yalnızca MCP sunucusu ve komut satırı). |

### veraPDF

PDF/A ve PDF/UA doğrulaması için veraPDF kullanılır. veraPDF bir Java programıdır, bu yüzden yanında Java çalışma ortamı da gerekir. UstaPDF ikisini de kendisi hazırlar:

- **Masaüstü uygulaması:** veraPDF ve bir Java çalışma ortamı kurulum paketinin içinde gelir. `dist:*` komutları bunları `scripts/vendor-verapdf.mjs` ile pakete koyar.
- **MCP sunucusu:** veraPDF ilk kullanımda `~/.ustapdf` klasörüne indirilir. Sürüm sabittir ve SHA-256 ile doğrulanır; kaynak Maven Central'dır. Bilgisayarda Java 17 veya üstü yoksa Eclipse Temurin JRE de Adoptium'dan indirilir. Kurulumu önceden yapmak için `node packages/mcp/dist/cli.js --setup` komutunu çalıştırın.
- **veraPDF kullanılamazsa** (çevrimdışıysanız ya da kurulum başarısız olduysa) yerleşik PDF/A denetimi devreye girer. Yerleşik denetim yalnızca en sık karşılaşılan kuralları kontrol eder.

### Neler sunar

- **136 araç** (133 PDF aracı ve editör köprüsü araçları). Her birinde okuma, yıkıcı ve idempotent ipuçları (annotations), kısa metin yanıtı ve görsel sonuçlar bulunur. Bilinmeyen bir parametre sessizce yok sayılmaz, reddedilir. `render_page` sayfayı modele resim olarak gösterir; isteğe bağlı koordinat ızgarası, arama vurgusu ve bölgeye yakınlaştırma destekler.
- **Kaynaklar:**
  - `ustapdf://documents`: açık belgelerin listesi
  - `ustapdf://doc/{id}/info`: belge bilgisi
  - `…/text/{page}`: sayfa metni
  - `…/page/{page}.png`: sayfa görüntüsü
  - `…/file.pdf`: PDF dosyasının kendisi
- **Hazır komutlar (prompts):**
  - `summarize`: belgeyi özetler
  - `fill_form`: formu doldurur
  - `redact_personal_data`: kişisel verileri karartır
  - `prepare_for_sharing`: belgeyi paylaşıma hazırlar
  - `make_searchable`: taranmış sayfaları aranabilir yapar
  - `review_contract`: sözleşmeyi inceler
  - `build_bookmarks`: yer imi oluşturur
- **Canlı editör köprüsü.** Editör açıkken Claude'un yaptığı her değişiklik editörde anında görünür. Sizin editörde yaptıklarınız da Claude'a yansır. `editor_status` aracı, ekranda hangi sayfanın açık olduğunu ve hangi metnin seçili olduğunu bildirir; bu sayede "bu sayfa" ve "seçili metin" gibi ifadeler anlaşılır. `show_in_editor` aracı sizi ilgili yere götürür, `open_editor` aracı editörü açar. Köprü yalnızca 127.0.0.1 üzerinde dinler ve başka web sitelerinden gelen bağlantıları reddeder.

## REST API

`ustapdf-mcp --api` her aracı `POST /api/v1/<araç>` olarak sunar. OpenAPI tanımı `/api/v1/openapi.json`, araç listesi ve örnekler `/api/v1/` adresindedir. PDF istekle gönderilir, değişen PDF yanıtla döner. Sunucu hiçbir şey saklamaz ve kendi diskindeki dosyaları okumaz.

```
curl -F file=@sozlesme.pdf -F 'args={"pages":"1","angle":90}' -H 'Accept: application/pdf' \
     http://127.0.0.1:7801/api/v1/rotate_pages -o donmus.pdf
```

- **İstek:** `multipart/form-data` (alanlar: `file` PDF, `args` JSON, diğer dosyalar adlarıyla) ya da JSON `{"args": {...}, "file": "<base64>", "files": {"imza.p12": "<base64>"}, "filePassword": "..."}`.
- **Yanıt:** JSON `{ok, text, data, warnings, images, document: {name, pages, pdf}, files}`; `Accept: application/pdf` ya da `?output=pdf` ile doğrudan PDF. Hatalar 400 döner ve `data.error.next` içerir.
- **Uzun işler:** `?async=1` hemen 202 ve bir iş kimliği döndürür; sonuç `GET /api/v1/jobs/<id>` adresinden alınır.
- **API anahtarları:** `ustapdf-mcp --new-api-key ekip [--key-tools get_info,ocr] [--key-rate 60]` bir anahtar üretir. Anahtar yalnızca bir kez gösterilir, dosyada özeti (SHA-256) saklanır. Anahtar varsa `/api` ve `/mcp` için `Authorization: Bearer <anahtar>` gerekir. Ayrıca `--list-api-keys`, `--revoke-api-key ekip` ve konteynerler için `USTAPDF_API_KEYS` kullanılabilir. Sunucu `--host 0.0.0.0` gibi yerel olmayan bir adreste anahtar olmadan başlamaz; o durumda canlı editör köprüsü de kapalıdır.

## Komut satırı

`@ustapdf/mcp` paketi, MCP sunucusunun yanında `ustapdf` komutunu da kurar (`npm i -g @ustapdf/mcp` ya da `npx -p @ustapdf/mcp ustapdf …`). Komut, editör ya da yapay zekâ olmadan araçları ve kayıtlı iş akışlarını çalıştırır:

```
ustapdf run "Taslak hazırla" "gelen/*.pdf" --param etiket=KOPYA -o cikti   # iş akışını çok dosyaya uygula
ustapdf rotate_pages sozlesme.pdf --pages 2 --angle 90 -o sozlesme-2.pdf    # tek araç (ya da: ustapdf tool rotate_pages …)
ustapdf text_to_pdf --text "Merhaba" -o merhaba.pdf
ustapdf watch gelen "Taslak hazırla"                                       # klasörü izle (Ctrl+C durdurur)
ustapdf tools | ustapdf help add_watermark | ustapdf workflows [show|import|export|delete]
```

- **Çıktı:** Değişen belge `-o` ile ya da `--in-place` ile yazılır; ikisi de verilmezse hiçbir şey yazılmaz ve komut 1 ile çıkar.
- **Değerler:** Araç şemasında metin olan bağımsız değişkenler metin kalır (`--pages 2`). Diğerleri JSON olarak okunur: sayılar, `true`/`false`, diziler. Karmaşık değerler için `--args '{…}'` kullanılabilir.
- **Desenler:** Windows'ta `*.pdf` desenlerini komutun kendisi genişletir.
- **Çıkış kodu:** Bir dosya bile başarısız olursa çıkış kodu 1'dir.

## Editör

```powershell
npm run dev                          # geliştirme sunucusu
npm run desktop -w @ustapdf/editor   # masaüstü uygulaması
npm run dist:win -w @ustapdf/editor  # Windows kurulum dosyası (NSIS) ve taşınabilir sürüm
```

**Claude'a bağlanma:** Editörün üst çubuğundaki **Claude bağlı / MCP köprüsü yok** göstergesine tıklayın. Masaüstü uygulaması UstaPDF eklentisini Claude Desktop'a kurar (eklenti kurulum dosyasının içindedir; yoksa sürüm sayfasından indirilir). Node.js gerekmez. Claude Code ve diğer istemciler için komutlar aynı pencerede kopyalanabilir. `dist:*` komutları eklentiyi kuruluma ekler (`USTAPDF_NO_MCPB=1` eklemez).

`dist:mac` ve `dist:linux` komutları macOS (dmg) ve Linux (AppImage, deb) paketlerini üretir.

- **Arayüz:** sol tarafta sayfa küçük resimleri (çoklu seçim, sürükle-bırak ile sıralama, döndürme, silme, çoğaltma); ortada sayfa görünümü (seçilebilir metin katmanıyla); araç çubuğunda 19 araç; sağda dört sekme: AI Asistan, Araçlar (her işlem için otomatik oluşturulan form), Belge, Form.
- **Kısayollar:**

  | Kısayol | İşlev |
  |---|---|
  | Ctrl+O | Aç |
  | Ctrl+S / Ctrl+Shift+S | Kaydet / Farklı kaydet |
  | Ctrl+P | Yazdır |
  | Ctrl+Z / Ctrl+Y | Geri al / Yinele |
  | Ctrl+F | Ara |
  | Ctrl+tekerlek | Yakınlaştır |
  | Delete | Seçili sayfaları sil |
  | Esc | Seçim aracına dön |

- **Kaydetme:** masaüstü uygulamasında dosya kendi yerine yazılır. Tarayıcıda MCP köprüsü bağlıysa dosya sunucu üzerinden asıl yerine kaydedilir; bağlı değilse indirilir.

### Yapay zekâ asistanı

Asistan, editördeki tüm PDF araçlarını kullanır ve sayfaları görüntü olarak da inceleyebilir. Kendi API anahtarınızla çalışır. Anahtar yalnızca bu tarayıcıda (localStorage) saklanır ve istekler doğrudan seçtiğiniz sağlayıcıya gider.

- **Sağlayıcılar:** Anthropic (varsayılan), OpenAI, Google Gemini ve OpenAI uyumlu sunucular (Ollama, LM Studio, OpenRouter). Uyumlu sunucuda adres ve model adı yazılır. Güvenlik nedeniyle yalnızca bu bilgisayardaki sunuculara ve `openrouter.ai` adresine bağlanılır.
- **Önce plan:** asistan belgeyi değiştirecek, kaydedecek ya da dönüştürecek bir iş yapmadan önce hangi araçları hangi sırayla çalıştıracağını listeler ve onayınızı bekler. Geri alınamayan adımlar (karartma, düzleştirme, temizleme) ve dosyaya yazan adımlar ayrıca işaretlenir. Onaylanan planda olmayan bir değişiklik çalıştırılmaz. Yalnızca okuyan araçlar plan gerektirmez; seçenek asistan ayarlarından kapatılabilir.
- **Küçük ve yerel modeller:** “Yalnızca temel araçlar” seçeneği modele 133 yerine en sık kullanılan 26 aracı verir. Sunucunun bağlam uzunluğunu (context) yüksek tutun.
- **Claude modelleri:** Claude Opus 5.5 (varsayılan), Sonnet 5.5, Haiku 5.5. Düşünme derecesi (effort) seçilebilir.
- **Yedek model (fallback) Claude'da açıktır.** Model bir isteği güvenlik gerekçesiyle reddederse, istek sunucu tarafında otomatik olarak uygun bir modelle yeniden denenir. Ekstra bir ayar gerekmez; istemezseniz `apps/editor/src/ai-anthropic.ts` dosyasından `fallbacks` satırını kaldırabilirsiniz.

## 3B ve Acrobat

`add_3d_model` bir modeli varsayılan olarak **PDF'in standart 3B açıklaması** olarak gömer (ISO 32000 `/3D`, ECMA-363 U3D):

1. **Model U3D'ye çevrilir.** UstaPDF'in kendi U3D yazıcısı kullanılır. Parçalar, renkler, normaller ve dönüşümler korunur.
   - Bu yazıcı, Intel'in referans kodlayıcısıyla bayt bayt aynı temel ağ bloklarını üretir.
2. **Görünüm hazırlanır:**
   - Başlangıç kamerası (`/3DV`) ve ışık düzeni ayarlanır.
   - Sayfa açıldığında etkinleştirme (`/3DA`) ayarlanır.
   - Bir **kapak resmi** konur. Kapak, UstaPDF'in yazılım çizicisiyle hazırlanır; 3B görünümdeki 📷 düğmesiyle istediğiniz açıdan yenilenebilir.
3. **Özgün dosya da saklanır.** Özgün model (STL, OBJ, glTF…) açıklamanın içinde ve belgenin ekler listesinde durur, böylece kayıpsız geri alınabilir.

Sonuç:

- **UstaPDF editörü** modeli döndürülebilir, yakınlaştırılabilir ve tel kafes olarak gösterilebilir bir 3B görünüm olarak açar.
- **Adobe Acrobat/Reader** modeli etkileşimli 3B olarak açar. Acrobat'ın güncel sürümlerinde 3B oynatma varsayılan olarak kapalıdır; *Tercihler → 3B ve Multimedya* bölümünden açılması gerekir. 3B desteklemeyen okuyucular kapak resmini gösterir.
- **`mode: "attachment"`** ile eski davranış seçilebilir: model ek olarak gömülür ve kapak resmiyle gösterilir.
- **Başka araçlarla oluşturulmuş PDF 3B içeriği** de okunur:
  - U3D içerik listelenir, editörde gösterilir, U3D olarak ya da özgün haliyle dışa aktarılır.
  - PRC içerik bulunur ve dışa aktarılır, ancak görüntülenemez (aşağıya bakın).

## Sınırlar

Bunlar bilinçli olarak yapılmadı ya da henüz yapılmadı:

- **Kurum sistemlerinde kabul:** PDF/A çıktısı veraPDF ile denetlenir; UYAP, e-Devlet, KEP ve e-Arşiv sistemlerinin bu dosyaları kabul edip etmediği henüz denenmedi. Deneme belgeleri ve nasıl bildirileceği: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).
- **İmza güveni:** sertifika zinciri yalnızca sistemin ve sizin eklediğiniz kök sertifikalara (`trustedRoots`, `USTAPDF_TRUST_DIR`) karşı denetlenir; AATL ve AB güvenilir listeleri kendiliğinden kullanılmaz. Kendinden imzalı sertifika belgenin değişmediğini kanıtlar ama kimliği kanıtlamaz; yasal geçerlilik için güvenilir bir sağlayıcının sertifikası (e-imza) gerekir.
- **PDF/A dönüştürme:** gömülemeyen CID fontları kullanan sayfalar resme çevrilir.
- **Otomatik etiketleme** sezgisel çalışır. Okuma sırası ve tablo yapısı sayfa düzeninden çıkarılır. Karmaşık sayfa düzenlerinde sonucu bir insanın gözden geçirmesi önerilir. Resimlere yer tutucu alternatif metin konur ve gerçek açıklamanın `set_alt_text` ile yazılması gerekir. Belgenin kendi fontlarından kaynaklanan PDF/UA hataları düzeltilmez; örneğin sembolik TrueType fontta `/Encoding` bulunması.
- **Metni değiştirme** satır içinde çalışır; paragrafı yeniden sarmaz. Dolu bir satıra çok daha uzun bir metin yazılırsa sonuç notunda uyarı verilir. Bu durumda `redact` ve `add_text` ile paragraf yeniden yazılabilir.
- **Yerleşik Office dönüştürücü** SmartArt, metin kutuları, çok sütunlu bölümler ve bölüm bazında farklı üst bilgiler çizmez. Birebir düzen için LibreOffice kullanılır.
- **3B:**
  - U3D'nin aşamalı (progressive) ağ blokları okunmaz; yalnızca temel ağ okunur. Acrobat'ın ürettiği dosyaların çoğu yalnızca temel ağ içerir.
  - PRC biçimi ne okunur ne yazılır; PRC içerik yalnızca bulunur ve olduğu gibi dışa aktarılır.
  - Animasyonlar ve JavaScript ile yönetilen 3B sahneler desteklenmez.

## Testler

```powershell
npm run build
npm test
```

Testler her aracı uçtan uca çalıştırır ve sonuçları doğrular. Çıktılar geçici klasörde `ustapdf-test` altına yazılır (`USTAPDF_TEST_OUT` ile değiştirilebilir). OCR testini de çalıştırmak için `USTAPDF_TEST_OCR=1` ortam değişkenini ayarlayın.

## Çeviri

Arayüz Türkçe ve İngilizce. Yeni bir dil eklemek için tek bir JSON dosyası yeterli; kod değişikliği gerekmez. Ayrıntılar [docs/TRANSLATING.md](docs/TRANSLATING.md) dosyasında.

## Lisans

UstaPDF **MIT** lisansı ile dağıtılır: ücretsiz kullanabilir, değiştirebilir ve dağıtabilirsiniz (ticari kullanım dahil). Kullanılan kütüphanelerin hepsi bu kullanıma izin verir:

| Kütüphane | Lisans |
|---|---|
| @cantoo/pdf-lib, @cantoo/fontkit | MIT |
| pdf.js (pdfjs-dist) | Apache-2.0 |
| three.js | MIT |
| tesseract.js | Apache-2.0 |
| Noto Sans, Noto Serif, Noto Sans Mono fontları | SIL Open Font License 1.1 |
| @napi-rs/canvas | MIT |
| @modelcontextprotocol/sdk | MIT |
| @anthropic-ai/sdk | MIT |
| zod, ws | MIT |
| fflate, fast-xml-parser, qrcode | MIT |
| node-forge | BSD-3-Clause (BSD-3-Clause OR GPL-2.0 çift lisansından BSD seçilir) |
| veraPDF (ayrı program olarak çalışır) | MPL-2.0 (MPL-2.0 OR GPL-3.0+ çift lisansından MPL seçilir) |
| Eclipse Temurin JRE (yalnızca Java yoksa) | GPL-2.0 + Classpath Exception |
| Liberation Sans fontları (pdf.js içinde) | GPL-2.0 + font istisnası: belgelere gömülmesi belgeyi GPL kapsamına sokmaz |
| Foxit fontları (pdf.js içinde) | BSD-3-Clause (PDFium) |
| Electron | MIT |

Uygulamayı dağıtırken bu kütüphanelerin lisans metinlerini de eklemeniz gerekir. Node kütüphanelerinin lisanslarını electron-builder paketin içine kendisi koyar. veraPDF ve Temurin `vendor/` klasöründe gelir. Lisans bilgileri `vendor/LICENSES.txt` dosyasında, Temurin'in yasal metinleri ise `vendor/jre/legal/` klasöründedir. Bu ikisi değiştirilmeden, ayrı programlar olarak dağıtılır; bu yüzden UstaPDF'in MIT lisansını etkilemezler.

---

## English summary

UstaPDF is a free, MIT-licensed PDF editor (web and desktop) with an MCP server. Claude, or any other MCP client, can use it to open, inspect, edit, annotate, fill, redact, encrypt, sign, time-stamp, OCR, convert, validate, tag, compare and repair PDFs, and to embed 3D models, using 108 tools.

- **Live bridge:** while the editor is open, the AI's edits appear in it immediately, and the editor reports what the user is looking at and what they have selected.
- **Built-in assistant:** the editor includes its own assistant. It runs on Claude (default: Opus 5.5, with server-side refusal fallback), OpenAI, Google Gemini, or an OpenAI-compatible server (Ollama, LM Studio, OpenRouter), with the user's own API key.
- **Setup:** add `npx -y @ustapdf/mcp@latest` as an MCP server in Claude Desktop, Claude Code or any MCP client (Node.js 20+). Desktop installers are on the Releases page. From source: `npm install && npm run build`, then `node packages/mcp/dist/cli.js`.
- **Beyond editing:**
  - Office ↔ PDF conversion: LibreOffice when installed, otherwise a built-in converter that draws charts, headers/footers with page fields, and footnotes.
  - Table extraction and visual diff.
  - In-place text replacement: the old glyphs are removed and the rest of the line reflows.
  - PAdES signatures with RFC 3161 time-stamps and long-term validation (DSS, OCSP/CRL, document time-stamps).
  - PDF/A conversion, with PDF/A and PDF/UA validation by the bundled veraPDF.
  - Automatic tagging of untagged PDFs, plus accessibility checks.
  - Embedded image extraction and QR codes.
- **3D:** models (STL, OBJ, glTF/GLB, PLY, U3D) are written as native PDF 3D annotations (U3D) with a view, lighting and poster. They are interactive in UstaPDF and in Adobe Acrobat/Reader.
- **Limits:**
  - Signer certificates are not checked against trust lists.
  - Text replacement does not re-wrap paragraphs.
  - PRC is detected but neither rendered nor written.
  - U3D progressive mesh updates are not decoded.
