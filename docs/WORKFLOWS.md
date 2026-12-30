# UstaPDF: typical workflows

Sequences of tool calls for common jobs. An AI agent connected over MCP finds the same recipes in the
server instructions; the arguments of every tool are in [TOOLS.md](TOOLS.md). All examples work the
same from the `ustapdf` command line (`ustapdf <tool> file.pdf --arg value -o out.pdf`).

Every edit can be undone (`undo`) until `save_pdf`. `save_pdf` over an existing file keeps the old one
as `<name>.bak.pdf`.

## OCR a scanned PDF, then edit its text

```
open_pdf      { "path": "tarama.pdf" }
render_page   { "page": 1 }                                  // look at it first
ocr           { "lang": "tur+eng", "mode": "editable" }      // "searchable" keeps the page image as it is
search_text   { "query": "Sözleşme" }                        // check that OCR read the words
replace_text  { "find": "15.01.2025", "replace": "20.01.2025" }
render_page   { "page": 1 }
save_pdf      { "path": "tarama-duzenlendi.pdf" }
```

`mode: "searchable"` (default) only adds an invisible text layer and never changes how the page looks:
use it for official documents. `editable` turns the words into real text (signatures and stamps stay
images), so `replace_text` can change them.

## Fill a form from data

```
open_pdf          { "path": "basvuru.pdf" }
list_form_fields  {}
fill_form         { "values": { "Ad Soyad": "Ayşe Yılmaz", "Şehir": "İzmir", "Onay": true } }
render_page       { "page": 1 }
save_pdf          { "path": "basvuru-dolu.pdf" }
```

All fields go in one `fill_form` call. Add `"flatten": true` when the result must no longer be editable.
A form without fields (a scanned or "flat" form): find the positions with `get_text_layout` or
`render_page {"grid": true}` and write the values with `add_text`.

## Remove personal data (KVKK / GDPR)

```
open_pdf             { "path": "dilekce.pdf" }
find_sensitive_data  {}                                          // TCKN, tax and passport numbers, IBAN, phone, labelled names…
get_text             {}                                          // names and addresses in running text: only a reader finds these
redact               { "names": ["Ayşe Yılmaz"], "sensitive": ["tckn", "iban", "phone"], "preview": true }
redact               { "names": ["Ayşe Yılmaz"], "sensitive": ["tckn", "iban", "phone"] }
search_text          { "query": "Ayşe" }                         // must find nothing
save_pdf             { "path": "dilekce-karartilmis.pdf" }
```

`names` finds a person in every spelling ("AYŞE YILMAZ", "Yılmaz, Ayşe", "Ayse Nur Yilmaz"); initials and a surname alone
are not taken. The same words are cleared from comments, form fields, bookmarks and links. ⚠ lines name what could
not be searched: scanned pages (run `ocr` first), attached files, text outside cropped pages.

`preview` shows what would go without changing anything. `redact` removes the text from the file. Where only
text lies in the areas the rest of the page stays as it was; a page with a picture or drawing in an area
becomes an image of itself (the result names those pages; run `ocr` on them if they must stay searchable).

## Sign with a time-stamp and long-term validation

```
open_pdf           { "path": "sozlesme.pdf" }
… every edit first: a signature breaks on any later change …
sign_pdf           { "certificatePath": "imza.p12", "password": "…", "reason": "Onaylıyorum",
                     "timestamp": true, "ltv": true, "page": 3, "x": 360, "y": 700 }
verify_signatures  {}
save_pdf           { "path": "sozlesme-imzali.pdf" }
```

`timestamp_pdf` and `add_ltv` can be added later; they keep the signatures valid.

## Archive as PDF/A

```
open_pdf          { "path": "rapor.pdf" }
convert_to_pdfa   { "level": "2b" }
check_pdfa        {}
save_pdf          { "path": "rapor-pdfa.pdf" }
```

## Merge, number and protect

```
merge_documents   { "sources": ["kapak.pdf", "rapor.pdf", "ekler.pdf"], "name": "dosya.pdf" }
add_page_numbers  { "format": "{page} / {total}" }
save_pdf          { "path": "dosya.pdf", "userPassword": "…" }
```

## The same steps on many files

```
save_workflow  { "name": "Taslak", "params": [{ "name": "etiket", "default": "TASLAK" }],
                 "steps": [{ "tool": "add_watermark", "args": { "text": "{{etiket}}" } },
                           { "tool": "add_page_numbers" }] }
batch_process  { "folder": "gelen", "workflow": "Taslak", "params": { "etiket": "KOPYA" } }
```

From the command line: `ustapdf run Taslak "gelen/*.pdf" --param etiket=KOPYA -o cikti`, or keep a
folder watched with `ustapdf watch gelen Taslak`.

## Connecting other MCP clients

The server is the same everywhere: `npx -y @ustapdf/mcp@latest` (Node.js 20+). With `@latest`, every restart of
the AI app fetches the newest server; the editor warns when the app still runs an older one.

| Client | Setup |
|---|---|
| Claude Desktop | Double-click the `.mcpb` file from the Releases page (no Node.js needed), or add the server to `claude_desktop_config.json` |
| Claude Code | `claude mcp add --scope user ustapdf -- npx -y @ustapdf/mcp@latest` |
| Cursor | `~/.cursor/mcp.json`: `{ "mcpServers": { "ustapdf": { "command": "npx", "args": ["-y", "@ustapdf/mcp@latest"] } } }` |
| VS Code | `.vscode/mcp.json`: `{ "servers": { "ustapdf": { "command": "npx", "args": ["-y", "@ustapdf/mcp@latest"] } } }` |
| OpenAI Codex | `~/.codex/config.toml`: `[mcp_servers.ustapdf]` with `command = "npx"` and `args = ["-y", "@ustapdf/mcp@latest"]` |
| Gemini CLI | `~/.gemini/settings.json`, same shape as Cursor |
| Windsurf | `~/.codeium/windsurf/mcp_config.json`, same shape as Cursor |
| Remote / HTTP clients | `npx -y @ustapdf/mcp@latest --http` serves MCP at `http://127.0.0.1:7801/mcp` |

On Windows some clients cannot start `npx` directly: use `"command": "cmd", "args": ["/c", "npx", "-y", "@ustapdf/mcp@latest"]`.
Useful options: `--root <folder>` (where relative paths start), `--sandbox` (no files outside it),
`--tools pages,content` (load fewer tools), `--tools core` (23 everyday tools, the rest on demand). See the README for all of them.
