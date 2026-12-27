# Privacy / Gizlilik

*Last updated: 28 December 2026. Applies to the UstaPDF desktop application (including the Microsoft Store package), the editor in the browser, the Android app, the MCP server and the command line.*

## Summary

UstaPDF has no account, no advertising, no analytics and no telemetry. The project runs no server that receives your data. Your documents are opened, changed and saved on your own device.

UstaPDF connects to the network only in the cases listed below. In each of them the connection goes straight from your device to the service named there; nothing passes through the UstaPDF project.

## When something leaves your device

| Feature | What is sent | To whom | When |
|---|---|---|---|
| **AI assistant** | Your request and the document content the assistant needs to answer it (text, and page images if you allow them), with your own API key | The provider you chose: Anthropic, OpenAI, Google (Gemini) or OpenRouter. Nothing leaves the device if you choose a model running on your own computer (Ollama, LM Studio) | Only when you set up the assistant and use it. "What may the AI read?" in the assistant limits it to certain pages, or to text without page images |
| **Update check** | A request for the public list of releases. No identifier and nothing about you or your documents | GitHub | Every time the desktop application starts, unless you turned the update check off in Settings or About; also when you press the update check in About. Security fixes arrive as updates, which is why the check is on by default. An update you accept is downloaded from GitHub. The Microsoft Store package is updated by the Store instead |
| **Time-stamp** (RFC 3161) | A hash of the document, never the document | The time-stamp server you chose (DigiCert by default) | When you sign with a time-stamp or add a document time-stamp |
| **Long-term validation, signature checks** | A request for certificate revocation data (OCSP/CRL) | The addresses written in the certificates | When you add LTV data or verify a signature |
| **OCR in the editor** | A request for the OCR engine and language data. The page being read is not sent | A public content delivery network | The first time you use OCR for a language |
| **Report a problem** | The text you see and can change: what you wrote, the version, the kind of operating system, the action used and the program's error message (quotations, file names, folders, addresses and long numbers are taken out). Your document is not attached | As you choose: the project's e-mail address (with your own e-mail program) or a public GitHub page | Only when you send it yourself; the program sends nothing on its own |
| **veraPDF / Java** (MCP server) | A download request | Maven Central, Adoptium | Once, on the first PDF/A or PDF/UA validation. The desktop application carries veraPDF inside it |

As with any connection, the service you connect to sees your IP address. What those services do with a request is governed by their own privacy policies.

## What is stored on your device

- Settings (language, layout, zoom, the update choice), saved workflows and a drawn signature, in the application's own storage on your device.
- The API key for the AI assistant, in the application's own storage on your device. It is sent only to the provider you chose.
- The password of your own time-stamp server, if you set one, encrypted in the operating system's secure store.
- When you save over a file with the MCP server, the replaced file is kept next to it as `<name>.bak.pdf`.

None of this is sent to the project or to anyone else. Removing the application's data folder removes all of it.

## Smart cards and certificates

When you sign with a certificate from the Windows certificate store or a smart card, the private key never leaves the store or the card, and the PIN is asked by Windows or the card's own driver, not by UstaPDF.

## Children

UstaPDF is a general-purpose tool. It does not knowingly collect information from anyone, including children.

## Changes and contact

Changes to this text are recorded in the history of this file. Questions: open an issue at <https://github.com/ustapdf/ustapdf/issues>.

---

# Gizlilik (Türkçe)

*Son güncelleme: 28 Aralık 2026. UstaPDF masaüstü uygulaması (Microsoft Store paketi dahil), tarayıcıdaki editör, Android uygulaması, MCP sunucusu ve komut satırı için geçerlidir.*

## Özet

UstaPDF'te hesap, reklam, analiz ya da telemetri yoktur. Projenin, verinizi alan bir sunucusu yoktur. Belgeleriniz kendi cihazınızda açılır, değiştirilir ve kaydedilir.

UstaPDF ağa yalnızca aşağıdaki durumlarda bağlanır. Her birinde bağlantı cihazınızdan doğrudan orada adı geçen hizmete gider; UstaPDF projesinin üzerinden hiçbir şey geçmez.

## Cihazınızdan ne zaman bir şey çıkar

| Özellik | Ne gönderilir | Kime | Ne zaman |
|---|---|---|---|
| **Yapay zekâ asistanı** | İsteğiniz ve asistanın yanıt için ihtiyaç duyduğu belge içeriği (metin; izin verirseniz sayfa görüntüleri), kendi API anahtarınızla | Seçtiğiniz sağlayıcıya: Anthropic, OpenAI, Google (Gemini) ya da OpenRouter. Kendi bilgisayarınızda çalışan bir model (Ollama, LM Studio) seçerseniz cihazdan bir şey çıkmaz | Yalnızca asistanı kurup kullandığınızda. Asistandaki "Yapay zekâ neyi okuyabilir?" ayarı onu belirli sayfalarla ya da sayfa görüntüsü olmadan yalnızca metinle sınırlar |
| **Güncelleme denetimi** | Herkese açık sürüm listesi için bir istek. Kimlik bilgisi, sizinle ya da belgelerinizle ilgili hiçbir şey gönderilmez | GitHub | Masaüstü uygulaması her açıldığında (güncelleme denetimini Ayarlar'dan ya da Hakkında'dan kapatmadıysanız); ayrıca Hakkında'daki güncelleme denetimine bastığınızda. Güvenlik düzeltmeleri güncellemeyle geldiği için denetim varsayılan olarak açıktır. Kabul ettiğiniz güncelleme GitHub'dan indirilir. Microsoft Store paketini ise Store günceller |
| **Zaman damgası** (RFC 3161) | Belgenin özeti (hash); belgenin kendisi asla | Seçtiğiniz zaman damgası sunucusuna (varsayılan DigiCert) | Zaman damgalı imza attığınızda ya da belge zaman damgası eklediğinizde |
| **Uzun süreli doğrulama, imza denetimi** | Sertifika iptal bilgisi (OCSP/CRL) isteği | Sertifikalarda yazan adreslere | LTV bilgisi eklediğinizde ya da imza doğruladığınızda |
| **Editörde OCR** | OCR motoru ve dil verisi için bir istek. Okunan sayfa gönderilmez | Herkese açık bir içerik dağıtım ağına | Bir dil için OCR'ı ilk kullandığınızda |
| **Sorun bildir** | Gördüğünüz ve değiştirebildiğiniz metin: ne yazdıysanız, sürüm, işletim sisteminin türü, kullanılan işlem ve programın hata iletisi (alıntılar, dosya adları, klasörler, adresler ve uzun sayılar çıkarılır). Belgeniz eklenmez | Seçiminize göre proje e-postası (kendi e-posta programınızla) ya da herkese açık GitHub sayfası | Yalnızca siz gönderdiğinizde; program kendiliğinden hiçbir şey göndermez |
| **veraPDF / Java** (MCP sunucusu) | İndirme isteği | Maven Central, Adoptium | İlk PDF/A ya da PDF/UA doğrulamasında bir kez. Masaüstü uygulamasında veraPDF içinde gelir |

Her bağlantıda olduğu gibi, bağlandığınız hizmet IP adresinizi görür. Bu hizmetlerin bir istekle ne yaptığı kendi gizlilik politikalarına bağlıdır.

## Cihazınızda ne saklanır

- Ayarlar (dil, yerleşim, yakınlaştırma, güncelleme tercihi), kayıtlı iş akışları ve çizdiğiniz imza; uygulamanın cihazınızdaki kendi deposunda.
- Yapay zekâ asistanının API anahtarı; uygulamanın cihazınızdaki kendi deposunda. Yalnızca seçtiğiniz sağlayıcıya gönderilir.
- Tanımladıysanız kendi zaman damgası sunucunuzun parolası; işletim sisteminin güvenli deposunda şifreli olarak.
- MCP sunucusuyla bir dosyanın üzerine kaydettiğinizde eski dosya yanında `<ad>.bak.pdf` olarak tutulur.

Bunların hiçbiri projeye ya da başkasına gönderilmez. Uygulamanın veri klasörünü silmek hepsini siler.

## Akıllı kartlar ve sertifikalar

Windows sertifika deposundaki ya da akıllı karttaki bir sertifikayla imzalarken özel anahtar depodan ya da karttan çıkmaz; PIN'i UstaPDF değil, Windows ya da kartın kendi sürücüsü sorar.

## Çocuklar

UstaPDF genel amaçlı bir araçtır. Çocuklar dahil hiç kimseden bilerek bilgi toplamaz.

## Değişiklikler ve iletişim

Bu metindeki değişiklikler dosyanın geçmişinde görülür. Sorular için: <https://github.com/ustapdf/ustapdf/issues>.
