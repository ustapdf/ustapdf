# UstaPDF benchmark

Measured 2026-12-19 with `node scripts/bench.mjs` on commit `8982835`.

| machine | |
| --- | --- |
| CPU | Intel(R) Core(TM) Ultra 9 275HX (24 logical cores) |
| RAM | 63.4 GB |
| OS | Windows_NT 10.0.26300 x64 (Windows 11) |
| Node | v24.18.0 (default V8 heap limit 4288 MB) |

## Method

- Every case runs in a fresh `node --expose-gc` child process. The child first opens the file with `open_pdf`
  (*setup*, not counted), runs `gc()`, then calls one tool through `callTool()` — the same entry point as the MCP
  server, with the Node host from `packages/mcp/src/host.ts`. `open_pdf` and `merge_documents` (which reads
  the file from disk) have no setup.
- **Time** is the wall time of that one tool call.
- **Peak RSS** is the whole process (Node + pdf.js + canvas + the open document), shown as
  `peak (+growth)`: growth is over the RSS right after setup and `gc()`. A bare child with the engine loaded sits at about
  122 MB. For cases with a setup, the peak is the highest of the 50 ms `process.memoryUsage()` samples
  taken during the operation (`maxRSS` would include the setup's own peak); for cases without a setup (`open_pdf`,
  `merge_documents`, `raw …`) it is `process.resourceUsage().maxRSS`. Samples can miss a short spike inside a long
  synchronous call, so read the sampled peaks as lower bounds (within ~10 % of `maxRSS` where both are comparable).
- **Peak heap** is the highest sampled V8 `heapUsed`. PDF bytes and images live outside the V8 heap (Buffers / ArrayBuffers),
  so for big files RSS is the number that matters.
- `raw …` rows call the libraries directly (pdf-lib `load`/`save`, pdf.js `getTextContent` on every page)
  to show where the time of the tools goes.
- Per-case timeout 10 min; timeouts and out-of-memory crashes are recorded, not fatal.
- Each case ran once; numbers on a busy desktop vary by roughly ±10–20 %.
- Raw results: `results.json` in the work folder (`<os temp>/ustapdf-bench` by default, or `BENCH_DIR`). No test PDFs are committed;
  the script generates them.

## Test files

| file | size | pages |
| --- | ---: | ---: |
| text-50.pdf | 0.1 MB | 50 |
| text-500.pdf | 1.2 MB | 500 |
| text-2000.pdf | 4.9 MB | 2000 |
| images-100mb.pdf | 109.1 MB | 15 |
| damaged-truncated70.pdf | 0.1 MB | 37 |
| damaged-badxref.pdf | 0.1 MB | 50 |
| damaged-badxref-classic.pdf | 0.1 MB | 50 |
| damaged-noeof.pdf | 0.1 MB | 50 |
| scan-5.pdf | 1.0 MB | 5 |

- `text-*`: typeset by `text_to_pdf` (50 pages of ~430 words and a table), grown with `merge_documents`.
- `images-100mb`: 15 random-noise JPEGs (2480×3508, A4 at 300 dpi) through `images_to_pdf`.
- `scan-5`: 5 text pages rendered at 150 dpi and rebuilt with `images_to_pdf` (no text layer) for `ocr`.
- Damaged copies of `text-50.pdf` (which uses an xref stream): `truncated70` keeps the first 70 % of the bytes;
  `badxref` points `startxref` at 63005 instead of 126011; `noeof` drops the final `%%EOF`;
  `badxref-classic` is text-50 re-saved with a classic xref table (no object streams), with `startxref` pointing at 63788 instead of 127576.

## Time per operation

| operation | text-50 | text-500 | text-2000 | images-100mb | truncated70 | badxref | badxref-classic | noeof | scan-5 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| open_pdf | 37 ms | 227 ms | 881 ms | 354 ms | 19 ms | 27 ms | 37 ms | 44 ms | 13 ms |
| get_info | 11 ms | 85 ms | 337 ms | 31 ms | 6 ms | 13 ms | 13 ms | 11 ms | – |
| get_text | 140 ms | 723 ms | 2.5 s | 78 ms | ✗ | 140 ms | 145 ms | 144 ms | – |
| search_text | 801 ms | 1.4 s | 1.5 s | 78 ms | ✗ | 817 ms | 772 ms | 1.0 s | – |
| render_page p1 | 800 ms | 794 ms | 854 ms | 1.6 s | ✗ | 885 ms | 723 ms | 990 ms | 929 ms |
| render_page mid | 771 ms | 843 ms | 828 ms | 1.7 s | ✗ | 839 ms | 785 ms | 966 ms | – |
| render_page mid, warm (p1 rendered first) | 35 ms | 40 ms | 40 ms | 810 ms | ✗ | 35 ms | 35 ms | 36 ms | – |
| get_text, warm (p1 rendered first) | 92 ms | 665 ms | 2.5 s | 5 ms | ✗ | 88 ms | 86 ms | 92 ms | – |
| split_document (10 parts) | 98 ms | 1.1 s | 5.2 s | 446 ms | 53 ms | 138 ms | 111 ms | 115 ms | – |
| merge_documents (file + itself) | 90 ms | 855 ms | 4.3 s | 485 ms | 118 ms | 114 ms | 132 ms | 126 ms | – |
| rotate_pages | 33 ms | 437 ms | 1.6 s | 146 ms | 24 ms | 78 ms | 45 ms | 33 ms | – |
| delete_pages | 37 ms | 454 ms | 1.8 s | 142 ms | 44 ms | 50 ms | 54 ms | 50 ms | – |
| optimize | 37 ms | 466 ms | 2.1 s | 142 ms | 55 ms | 53 ms | 60 ms | 53 ms | – |
| add_watermark | 64 ms | 672 ms | 2.7 s | 173 ms | 70 ms | 56 ms | 95 ms | 86 ms | – |
| add_page_numbers | 88 ms | 598 ms | 2.7 s | 159 ms | 56 ms | 97 ms | 94 ms | 84 ms | – |
| redact page 1 (text query; area on images) | 1.1 s | 1.5 s | 3.4 s | 2.1 s | ✗ | 1.1 s | 1.1 s | 1.2 s | – |
| sign_pdf | 92 ms | 548 ms | 2.5 s | 7.3 s | 91 ms | 92 ms | 92 ms | 112 ms | – |
| save_pdf | 3 ms | 3 ms | 12 ms | 34 ms | 2 ms | 2 ms | 3 ms | 3 ms | 3 ms |
| raw pdf-lib load | 17 ms | 66 ms | 290 ms | 44 ms | 8 ms | 12 ms | 12 ms | 21 ms | – |
| raw pdf-lib load+save | 42 ms | 329 ms | 1.6 s | 117 ms | 22 ms | 58 ms | 46 ms | 53 ms | – |
| raw pdf.js text, all pages | 129 ms | 707 ms | 2.5 s | 117 ms | ✗ | 134 ms | 132 ms | 130 ms | – |
| ocr (5 pages, tur+eng) | – | – | – | – | – | – | – | – | 8.1 s |

## Peak RSS during the operation, MB (growth over the open document)

| operation | text-50 | text-500 | text-2000 | images-100mb | truncated70 | badxref | badxref-classic | noeof | scan-5 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| open_pdf | 126 (+4) | 146 (+24) | 210 (+87) | 779 (+657) | 125 (+3) | 126 (+4) | 127 (+5) | 126 (+4) | 133 (+10) |
| get_info | 126 (+0) | 166 (+4) | 257 (+41) | 339 (+109) | 130 (+0) | 124 (+0) | 125 (+0) | 125 (+0) | – |
| get_text | 172 (+46) | 251 (+88) | 323 (+107) | 347 (+115) | ✗ | 173 (+47) | 175 (+48) | 172 (+49) | – |
| search_text | 214 (+88) | 294 (+131) | 315 (+96) | 346 (+115) | ✗ | 215 (+90) | 215 (+90) | 216 (+91) | – |
| render_page p1 | 181 (+56) | 216 (+54) | 278 (+62) | 453 (+221) | ✗ | 181 (+55) | 181 (+56) | 181 (+55) | 198 (+74) |
| render_page mid | 180 (+56) | 216 (+54) | 279 (+63) | 453 (+221) | ✗ | 181 (+54) | 181 (+56) | 181 (+56) | – |
| render_page mid, warm (p1 rendered first) | 180 (+0) | 226 (+0) | 301 (+1) | 466 (+38) | ✗ | 182 (+0) | 181 (+0) | 181 (+0) | – |
| get_text, warm (p1 rendered first) | 210 (+29) | 300 (+74) | 375 (+90) | 429 (+1) | ✗ | 212 (+31) | 212 (+31) | 208 (+29) | – |
| split_document (10 parts) | 138 (+13) | 203 (+41) | 284 (+71) | 449 (+218) | 137 (+7) | 138 (+12) | 140 (+15) | 138 (+13) | – |
| merge_documents (file + itself) | 127 (+4) | 183 (+60) | 298 (+176) | 844 (+721) | 129 (+6) | 127 (+4) | 128 (+6) | 127 (+4) | – |
| rotate_pages | 127 (+2) | 167 (+5) | 258 (+45) | 450 (+218) | 131 (+1) | 127 (+0) | 127 (+1) | 126 (+1) | – |
| delete_pages | 127 (+0) | 168 (+7) | 260 (+43) | 448 (+217) | 131 (+0) | 126 (+0) | 127 (+1) | 125 (+1) | – |
| optimize | 126 (+0) | 172 (+9) | 259 (+54) | 450 (+218) | 125 (+1) | 126 (+1) | 128 (+1) | 126 (+1) | – |
| add_watermark | 136 (+11) | 196 (+34) | 289 (+75) | 450 (+218) | 139 (+9) | 136 (+11) | 136 (+11) | 137 (+10) | – |
| add_page_numbers | 134 (+9) | 198 (+37) | 304 (+84) | 451 (+220) | 140 (+10) | 134 (+9) | 134 (+9) | 137 (+12) | – |
| redact page 1 (text query; area on images) | 225 (+100) | 266 (+103) | 363 (+147) | 626 (+394) | ✗ | 227 (+101) | 226 (+101) | 227 (+100) | – |
| sign_pdf | 140 (+15) | 180 (+18) | 278 (+62) | 728 (+496) | 139 (+9) | 138 (+14) | 140 (+15) | 139 (+13) | – |
| save_pdf | 125 (+0) | 162 (+0) | 213 (+0) | 232 (+0) | 130 (+0) | 125 (+0) | 125 (+0) | 125 (+0) | 124 (+0) |
| raw pdf-lib load | 125 (+3) | 134 (+10) | 159 (+36) | 233 (+110) | 125 (+2) | 126 (+3) | 127 (+3) | 126 (+3) | – |
| raw pdf-lib load+save | 125 (+3) | 136 (+14) | 175 (+52) | 342 (+219) | 125 (+2) | 126 (+3) | 127 (+3) | 125 (+3) | – |
| raw pdf.js text, all pages | 143 (+21) | 255 (+133) | 309 (+186) | 355 (+233) | ✗ | 143 (+20) | 145 (+20) | 143 (+20) | – |
| ocr (5 pages, tur+eng) | – | – | – | – | – | – | – | – | 537 (+412) |

## Setup cost (open_pdf before each case)

| file | open_pdf | peak RSS | peak heap |
| --- | ---: | ---: | ---: |
| text-50 | 37 ms | 126 MB | 40 MB |
| text-500 | 227 ms | 146 MB | 44 MB |
| text-2000 | 881 ms | 210 MB | 70 MB |
| images-100mb | 354 ms | 779 MB | 29 MB |
| truncated70 | 19 ms | 125 MB | 38 MB |
| badxref | 27 ms | 126 MB | 40 MB |
| badxref-classic | 37 ms | 127 MB | 40 MB |
| noeof | 44 ms | 126 MB | 40 MB |
| scan-5 | 13 ms | 133 MB | 31 MB |

## Failures

| file | operation | kind | message |
| --- | --- | --- | --- |
| truncated70 | get_text | error | get_text: get_text failed: Invalid PDF structure. |
| truncated70 | search_text | error | search_text: search_text failed: Invalid PDF structure. |
| truncated70 | render_page p1 | error | render_page: render_page failed: Invalid PDF structure. |
| truncated70 | render_page mid | error | render_page: render_page failed: Invalid PDF structure. |
| truncated70 | render_page mid, warm (p1 rendered first) | error | setup (open_pdf) failed: render_page: render_page failed: Invalid PDF structure. |
| truncated70 | get_text, warm (p1 rendered first) | error | setup (open_pdf) failed: render_page: render_page failed: Invalid PDF structure. |
| truncated70 | redact page 1 (text query; area on images) | error | redact: redact failed: Invalid PDF structure. |
| truncated70 | raw pdf.js text, all pages | error | Invalid PDF structure. |

## All cases

| file | operation | time | RSS before MB | op peak RSS MB | process maxRSS MB | peak heap MB | result |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| text-50 | open_pdf | 37 ms | 122 | 126 | 126 | 40 | Opened "text-50.pdf" [d1] · 50 pages · 123.6 KB \| Title: Benchmark text |
| text-50 | get_info | 11 ms | 126 | 126 | 128 | 34 | "text-50.pdf" [d1] · 50 pages · 123.6 KB \| PDF 1.7 · pages: A4 (50) |
| text-50 | get_text | 140 ms | 126 | 172 | 173 | 57 | --- page 1 --- \| Section 1 |
| text-50 | search_text | 801 ms | 126 | 214 | 214 | 52 | 50 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1),  |
| text-50 | render_page p1 | 800 ms | 125 | 181 | 181 | 41 | Page 1/50 of text-50.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-50 | render_page mid | 771 ms | 124 | 180 | 180 | 41 | Page 25/50 of text-50.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-50 | render_page mid, warm (p1 rendered first) | 35 ms | 180 | 180 | 183 | 37 | Page 25/50 of text-50.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-50 | get_text, warm (p1 rendered first) | 92 ms | 181 | 210 | 210 | 63 | --- page 1 --- \| Section 1 |
| text-50 | split_document (10 parts) | 98 ms | 125 | 138 | 140 | 37 | Split text-50.pdf into 10 part(s): \| [d2] text-50-01.pdf (pages 1-5) |
| text-50 | merge_documents (file + itself) | 90 ms | 123 | 127 | 127 | 43 | Merged text-50.pdf + text-50.pdf → "merged.pdf" [d1] · 100 pages · 247.7 KB · unsaved changes |
| text-50 | rotate_pages | 33 ms | 125 | 127 | 127 | 39 | ✓ rotate all by 90° \| "text-50.pdf" [d1] · 50 pages · 124.2 KB · unsaved changes (undo available) |
| text-50 | delete_pages | 37 ms | 127 | 127 | 128 | 39 | ✓ delete pages 1 \| "text-50.pdf" [d1] · 49 pages · 122.5 KB · unsaved changes (undo available) |
| text-50 | optimize | 37 ms | 126 | 126 | 128 | 39 | ✓ optimize \| "text-50.pdf" [d1] · 50 pages · 123 KB · unsaved changes (undo available) |
| text-50 | add_watermark | 64 ms | 126 | 136 | 137 | 42 | ✓ watermark "BENCHMARK" \| "text-50.pdf" [d1] · 50 pages · 140.9 KB · unsaved changes (undo available) |
| text-50 | add_page_numbers | 88 ms | 125 | 134 | 138 | 42 | ✓ add page numbers \| "text-50.pdf" [d1] · 50 pages · 138.3 KB · unsaved changes (undo available) |
| text-50 | redact page 1 (text query; area on images) | 1.1 s | 125 | 225 | 245 | 44 | ✓ redact 1 area(s) \| "text-50.pdf" [d1] · 50 pages · 406.2 KB · unsaved changes (undo available) |
| text-50 | sign_pdf | 92 ms | 125 | 140 | 145 | 43 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| text-50 | save_pdf | 3 ms | 125 | 125 | 128 | 31 | Saved text-50.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\d63436ae-eb20-48c5-9634- |
| text-50 | raw pdf-lib load | 17 ms | 123 | 125 | 125 | 34 | 50 pages |
| text-50 | raw pdf-lib load+save | 42 ms | 122 | 125 | 125 | 36 | 50 pages, 0.1 MB |
| text-50 | raw pdf.js text, all pages | 129 ms | 122 | 143 | 143 | 46 | 50 pages, 85910 chars |
| text-500 | open_pdf | 227 ms | 122 | 146 | 146 | 44 | Opened "text-500.pdf" [d1] · 500 pages · 1247.2 KB |
| text-500 | get_info | 85 ms | 162 | 166 | 171 | 61 | "text-500.pdf" [d1] · 500 pages · 1247.2 KB \| PDF 1.7 · pages: A4 (500) |
| text-500 | get_text | 723 ms | 163 | 251 | 261 | 97 | --- page 1 --- \| Section 1 |
| text-500 | search_text | 1.4 s | 163 | 294 | 304 | 101 | 500 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1), |
| text-500 | render_page p1 | 794 ms | 163 | 216 | 216 | 51 | Page 1/500 of text-500.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-500 | render_page mid | 843 ms | 162 | 216 | 216 | 51 | Page 250/500 of text-500.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-500 | render_page mid, warm (p1 rendered first) | 40 ms | 226 | 226 | 231 | 40 | Page 250/500 of text-500.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-500 | get_text, warm (p1 rendered first) | 665 ms | 226 | 300 | 304 | 107 | --- page 1 --- \| Section 1 |
| text-500 | split_document (10 parts) | 1.1 s | 162 | 203 | 203 | 78 | Split text-500.pdf into 10 part(s): \| [d2] text-500-01.pdf (pages 1-50) |
| text-500 | merge_documents (file + itself) | 855 ms | 123 | 183 | 183 | 69 | Merged text-500.pdf + text-500.pdf → "merged.pdf" [d1] · 1000 pages · 2510.5 KB · unsaved changes |
| text-500 | rotate_pages | 437 ms | 162 | 167 | 171 | 52 | ✓ rotate all by 90° \| "text-500.pdf" [d1] · 500 pages · 1252.6 KB · unsaved changes (undo available) |
| text-500 | delete_pages | 454 ms | 161 | 168 | 170 | 51 | ✓ delete pages 1 \| "text-500.pdf" [d1] · 499 pages · 1246.1 KB · unsaved changes (undo available) |
| text-500 | optimize | 466 ms | 163 | 172 | 175 | 51 | ✓ optimize \| "text-500.pdf" [d1] · 500 pages · 1247.2 KB · unsaved changes (undo available) |
| text-500 | add_watermark | 672 ms | 162 | 196 | 206 | 50 | ✓ watermark "BENCHMARK" \| "text-500.pdf" [d1] · 500 pages · 1420.7 KB · unsaved changes (undo available) |
| text-500 | add_page_numbers | 598 ms | 161 | 198 | 216 | 58 | ✓ add page numbers \| "text-500.pdf" [d1] · 500 pages · 1396.3 KB · unsaved changes (undo available) |
| text-500 | redact page 1 (text query; area on images) | 1.5 s | 163 | 266 | 297 | 62 | ✓ redact 1 area(s) \| "text-500.pdf" [d1] · 500 pages · 1530.5 KB · unsaved changes (undo available) |
| text-500 | sign_pdf | 548 ms | 163 | 180 | 198 | 57 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| text-500 | save_pdf | 3 ms | 162 | 162 | 171 | 31 | Saved text-500.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\61e60290-419f-4eb1-96db |
| text-500 | raw pdf-lib load | 66 ms | 123 | 134 | 134 | 39 | 500 pages |
| text-500 | raw pdf-lib load+save | 329 ms | 123 | 136 | 136 | 45 | 500 pages, 1.2 MB |
| text-500 | raw pdf.js text, all pages | 707 ms | 123 | 255 | 255 | 83 | 500 pages, 859100 chars |
| text-2000 | open_pdf | 881 ms | 123 | 210 | 210 | 70 | Opened "text-2000.pdf" [d1] · 2000 pages · 5039.8 KB |
| text-2000 | get_info | 337 ms | 216 | 257 | 257 | 81 | "text-2000.pdf" [d1] · 2000 pages · 5039.8 KB \| PDF 1.7 · pages: A4 (2000) |
| text-2000 | get_text | 2.5 s | 216 | 323 | 323 | 146 | --- page 1 --- \| Section 1 |
| text-2000 | search_text | 1.5 s | 219 | 315 | 327 | 111 | 500 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1), |
| text-2000 | render_page p1 | 854 ms | 216 | 278 | 278 | 95 | Page 1/2000 of text-2000.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-2000 | render_page mid | 828 ms | 216 | 279 | 279 | 96 | Page 1000/2000 of text-2000.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-2000 | render_page mid, warm (p1 rendered first) | 40 ms | 300 | 301 | 311 | 46 | Page 1000/2000 of text-2000.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| text-2000 | get_text, warm (p1 rendered first) | 2.5 s | 286 | 375 | 375 | 148 | --- page 1 --- \| Section 1 |
| text-2000 | split_document (10 parts) | 5.2 s | 213 | 284 | 284 | 102 | Split text-2000.pdf into 10 part(s): \| [d2] text-2000-01.pdf (pages 1-200) |
| text-2000 | merge_documents (file + itself) | 4.3 s | 122 | 298 | 298 | 118 | Merged text-2000.pdf + text-2000.pdf → "merged.pdf" [d1] · 4000 pages · 10089.6 KB · unsaved changes |
| text-2000 | rotate_pages | 1.6 s | 213 | 258 | 259 | 93 | ✓ rotate all by 90° \| "text-2000.pdf" [d1] · 2000 pages · 5061.3 KB · unsaved changes (undo available) |
| text-2000 | delete_pages | 1.8 s | 216 | 260 | 261 | 97 | ✓ delete pages 1 \| "text-2000.pdf" [d1] · 1999 pages · 5038.7 KB · unsaved changes (undo available) |
| text-2000 | optimize | 2.1 s | 206 | 259 | 260 | 92 | ✓ optimize \| "text-2000.pdf" [d1] · 2000 pages · 5039.8 KB · unsaved changes (undo available) |
| text-2000 | add_watermark | 2.7 s | 215 | 289 | 308 | 91 | ✓ watermark "BENCHMARK" \| "text-2000.pdf" [d1] · 2000 pages · 5733.3 KB · unsaved changes (undo available) |
| text-2000 | add_page_numbers | 2.7 s | 219 | 304 | 316 | 91 | ✓ add page numbers \| "text-2000.pdf" [d1] · 2000 pages · 5636.3 KB · unsaved changes (undo available) |
| text-2000 | redact page 1 (text query; area on images) | 3.4 s | 216 | 363 | 386 | 95 | ✓ redact 1 area(s) \| "text-2000.pdf" [d1] · 2000 pages · 5323.2 KB · unsaved changes (undo available) |
| text-2000 | sign_pdf | 2.5 s | 216 | 278 | 318 | 86 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| text-2000 | save_pdf | 12 ms | 213 | 213 | 237 | 32 | Saved text-2000.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\b8fb95a7-dfb4-42a7-b1b |
| text-2000 | raw pdf-lib load | 290 ms | 123 | 159 | 159 | 59 | 2000 pages |
| text-2000 | raw pdf-lib load+save | 1.6 s | 123 | 175 | 175 | 63 | 2000 pages, 4.9 MB |
| text-2000 | raw pdf.js text, all pages | 2.5 s | 122 | 309 | 309 | 137 | 2000 pages, 3436400 chars |
| images-100mb | open_pdf | 354 ms | 122 | 779 | 779 | 29 | Opened "images-100mb.pdf" [d1] · 15 pages · 111729.7 KB |
| images-100mb | get_info | 31 ms | 231 | 339 | 777 | 29 | "images-100mb.pdf" [d1] · 15 pages · 111729.7 KB \| PDF 1.7 · pages: 1860x2631pt (15) |
| images-100mb | get_text | 78 ms | 232 | 347 | 779 | 32 | --- page 1 --- \| [no text layer: image-only page, try ocr] |
| images-100mb | search_text | 78 ms | 231 | 346 | 777 | 32 | No matches. |
| images-100mb | render_page p1 | 1.6 s | 232 | 453 | 778 | 30 | Page 1/15 of images-100mb.pdf: 1860x2631 pt rendered at 1697x2400px (1 pt = 0.912 px). |
| images-100mb | render_page mid | 1.7 s | 231 | 453 | 778 | 30 | Page 8/15 of images-100mb.pdf: 1860x2631 pt rendered at 1697x2400px (1 pt = 0.912 px). |
| images-100mb | render_page mid, warm (p1 rendered first) | 810 ms | 428 | 466 | 785 | 31 | Page 8/15 of images-100mb.pdf: 1860x2631 pt rendered at 1697x2400px (1 pt = 0.912 px). |
| images-100mb | get_text, warm (p1 rendered first) | 5 ms | 429 | 429 | 785 | 32 | --- page 1 --- \| [no text layer: image-only page, try ocr] |
| images-100mb | split_document (10 parts) | 446 ms | 231 | 449 | 777 | 29 | Split images-100mb.pdf into 8 part(s): \| [d2] images-100mb-01.pdf (pages 1-2) |
| images-100mb | merge_documents (file + itself) | 485 ms | 123 | 844 | 844 | 30 | Merged images-100mb.pdf + images-100mb.pdf → "merged.pdf" [d1] · 30 pages · 223458.8 KB · unsaved changes |
| images-100mb | rotate_pages | 146 ms | 232 | 450 | 778 | 29 | ✓ rotate all by 90° \| "images-100mb.pdf" [d1] · 15 pages · 111729.8 KB · unsaved changes (undo available) |
| images-100mb | delete_pages | 142 ms | 232 | 448 | 777 | 29 | ✓ delete pages 1 \| "images-100mb.pdf" [d1] · 14 pages · 111729.5 KB · unsaved changes (undo available) |
| images-100mb | optimize | 142 ms | 232 | 450 | 778 | 29 | ✓ optimize \| "images-100mb.pdf" [d1] · 15 pages · 111729.7 KB · unsaved changes (undo available) |
| images-100mb | add_watermark | 173 ms | 232 | 450 | 777 | 29 | ✓ watermark "BENCHMARK" \| "images-100mb.pdf" [d1] · 15 pages · 111734.9 KB · unsaved changes (undo available) |
| images-100mb | add_page_numbers | 159 ms | 231 | 451 | 777 | 32 | ✓ add page numbers \| "images-100mb.pdf" [d1] · 15 pages · 111734.2 KB · unsaved changes (undo available) |
| images-100mb | redact page 1 (text query; area on images) | 2.1 s | 232 | 626 | 778 | 31 | ✓ redact 1 area(s) \| "images-100mb.pdf" [d1] · 15 pages · 115318.5 KB · unsaved changes (undo available) |
| images-100mb | sign_pdf | 7.3 s | 232 | 728 | 808 | 29 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| images-100mb | save_pdf | 34 ms | 232 | 232 | 777 | 29 | Saved images-100mb.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\f5cbe61e-9d27-40e3- |
| images-100mb | raw pdf-lib load | 44 ms | 122 | 233 | 233 | 30 | 15 pages |
| images-100mb | raw pdf-lib load+save | 117 ms | 123 | 342 | 342 | 31 | 15 pages, 109.1 MB |
| images-100mb | raw pdf.js text, all pages | 117 ms | 123 | 355 | 355 | 34 | 15 pages, 0 chars |
| truncated70 | open_pdf | 19 ms | 123 | 125 | 125 | 38 | Opened "damaged-truncated70.pdf" [d1] · 37 pages · 86.5 KB |
| truncated70 | get_info | 6 ms | 130 | 130 | 132 | 33 | "damaged-truncated70.pdf" [d1] · 37 pages · 86.5 KB \| PDF 1.7 · pages: A4 (37) |
| truncated70 | get_text | ✗ | 130 | 138 | 143 | 36 | get_text: get_text failed: Invalid PDF structure. |
| truncated70 | search_text | ✗ | 130 | 138 | 143 | 36 | search_text: search_text failed: Invalid PDF structure. |
| truncated70 | render_page p1 | ✗ | 130 | 138 | 143 | 36 | render_page: render_page failed: Invalid PDF structure. |
| truncated70 | render_page mid | ✗ | 130 | 138 | 143 | 36 | render_page: render_page failed: Invalid PDF structure. |
| truncated70 | render_page mid, warm (p1 rendered first) | ✗ |  |  |  |  | setup (open_pdf) failed: render_page: render_page failed: Invalid PDF structure. |
| truncated70 | get_text, warm (p1 rendered first) | ✗ |  |  |  |  | setup (open_pdf) failed: render_page: render_page failed: Invalid PDF structure. |
| truncated70 | split_document (10 parts) | 53 ms | 130 | 137 | 137 | 43 | Split damaged-truncated70.pdf into 8 part(s): \| [d2] damaged-truncated70-01.pdf (pages 1-5) |
| truncated70 | merge_documents (file + itself) | 118 ms | 123 | 129 | 129 | 45 | Merged damaged-truncated70.pdf + damaged-truncated70.pdf → "merged.pdf" [d1] · 74 pages · 174.1 KB · unsaved changes |
| truncated70 | rotate_pages | 24 ms | 130 | 131 | 131 | 37 | ✓ rotate all by 90° \| "damaged-truncated70.pdf" [d1] · 37 pages · 87.1 KB · unsaved changes (undo available) |
| truncated70 | delete_pages | 44 ms | 131 | 131 | 132 | 37 | ✓ delete pages 1 \| "damaged-truncated70.pdf" [d1] · 36 pages · 85.6 KB · unsaved changes (undo available) |
| truncated70 | optimize | 55 ms | 123 | 125 | 125 | 37 | ✓ optimize \| "damaged-truncated70.pdf" [d1] · 37 pages · 86.6 KB · unsaved changes (undo available) |
| truncated70 | add_watermark | 70 ms | 130 | 139 | 139 | 43 | ✓ watermark "BENCHMARK" \| "damaged-truncated70.pdf" [d1] · 37 pages · 99.5 KB · unsaved changes (undo available) |
| truncated70 | add_page_numbers | 56 ms | 130 | 140 | 140 | 43 | ✓ add page numbers \| "damaged-truncated70.pdf" [d1] · 37 pages · 97.6 KB · unsaved changes (undo available) |
| truncated70 | redact page 1 (text query; area on images) | ✗ | 130 | 137 | 142 | 36 | redact: redact failed: Invalid PDF structure. |
| truncated70 | sign_pdf | 91 ms | 130 | 139 | 146 | 35 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| truncated70 | save_pdf | 2 ms | 129 | 130 | 132 | 30 | Saved damaged-truncated70.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\526f73fc-477 |
| truncated70 | raw pdf-lib load | 8 ms | 122 | 125 | 125 | 33 | 37 pages |
| truncated70 | raw pdf-lib load+save | 22 ms | 123 | 125 | 125 | 34 | 37 pages, 0.1 MB |
| truncated70 | raw pdf.js text, all pages | ✗ | 123 | 137 | 137 | 35 | Invalid PDF structure. |
| badxref | open_pdf | 27 ms | 123 | 126 | 126 | 40 | Opened "damaged-badxref.pdf" [d1] · 50 pages · 123.6 KB \| Title: Benchmark text |
| badxref | get_info | 13 ms | 124 | 124 | 127 | 34 | "damaged-badxref.pdf" [d1] · 50 pages · 123.6 KB \| PDF 1.7 · pages: A4 (50) |
| badxref | get_text | 140 ms | 125 | 173 | 173 | 60 | --- page 1 --- \| Section 1 |
| badxref | search_text | 817 ms | 125 | 215 | 215 | 55 | 50 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1),  |
| badxref | render_page p1 | 885 ms | 126 | 181 | 181 | 42 | Page 1/50 of damaged-badxref.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref | render_page mid | 839 ms | 127 | 181 | 181 | 42 | Page 25/50 of damaged-badxref.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref | render_page mid, warm (p1 rendered first) | 35 ms | 182 | 182 | 182 | 37 | Page 25/50 of damaged-badxref.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref | get_text, warm (p1 rendered first) | 88 ms | 181 | 212 | 212 | 58 | --- page 1 --- \| Section 1 |
| badxref | split_document (10 parts) | 138 ms | 126 | 138 | 141 | 43 | Split damaged-badxref.pdf into 10 part(s): \| [d2] damaged-badxref-01.pdf (pages 1-5) |
| badxref | merge_documents (file + itself) | 114 ms | 123 | 127 | 127 | 42 | Merged damaged-badxref.pdf + damaged-badxref.pdf → "merged.pdf" [d1] · 100 pages · 247.7 KB · unsaved changes |
| badxref | rotate_pages | 78 ms | 127 | 127 | 128 | 39 | ✓ rotate all by 90° \| "damaged-badxref.pdf" [d1] · 50 pages · 124.2 KB · unsaved changes (undo available) |
| badxref | delete_pages | 50 ms | 126 | 126 | 128 | 39 | ✓ delete pages 1 \| "damaged-badxref.pdf" [d1] · 49 pages · 122.5 KB · unsaved changes (undo available) |
| badxref | optimize | 53 ms | 125 | 126 | 128 | 39 | ✓ optimize \| "damaged-badxref.pdf" [d1] · 50 pages · 123 KB · unsaved changes (undo available) |
| badxref | add_watermark | 56 ms | 125 | 136 | 137 | 45 | ✓ watermark "BENCHMARK" \| "damaged-badxref.pdf" [d1] · 50 pages · 140.9 KB · unsaved changes (undo available) |
| badxref | add_page_numbers | 97 ms | 126 | 134 | 138 | 42 | ✓ add page numbers \| "damaged-badxref.pdf" [d1] · 50 pages · 138.3 KB · unsaved changes (undo available) |
| badxref | redact page 1 (text query; area on images) | 1.1 s | 125 | 227 | 247 | 45 | ✓ redact 1 area(s) \| "damaged-badxref.pdf" [d1] · 50 pages · 406.2 KB · unsaved changes (undo available) |
| badxref | sign_pdf | 92 ms | 125 | 138 | 146 | 42 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| badxref | save_pdf | 2 ms | 125 | 125 | 127 | 31 | Saved damaged-badxref.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\07beb4fa-4d0d-43 |
| badxref | raw pdf-lib load | 12 ms | 123 | 126 | 126 | 34 | 50 pages |
| badxref | raw pdf-lib load+save | 58 ms | 123 | 126 | 126 | 36 | 50 pages, 0.1 MB |
| badxref | raw pdf.js text, all pages | 134 ms | 122 | 143 | 143 | 48 | 50 pages, 85910 chars |
| badxref-classic | open_pdf | 37 ms | 123 | 127 | 127 | 40 | Opened "damaged-badxref-classic.pdf" [d1] · 50 pages · 127 KB \| Title: Benchmark text |
| badxref-classic | get_info | 13 ms | 125 | 125 | 129 | 34 | "damaged-badxref-classic.pdf" [d1] · 50 pages · 127 KB \| PDF 1.7 · pages: A4 (50) |
| badxref-classic | get_text | 145 ms | 127 | 175 | 175 | 59 | --- page 1 --- \| Section 1 |
| badxref-classic | search_text | 772 ms | 125 | 215 | 215 | 55 | 50 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1),  |
| badxref-classic | render_page p1 | 723 ms | 125 | 181 | 181 | 42 | Page 1/50 of damaged-badxref-classic.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref-classic | render_page mid | 785 ms | 125 | 181 | 181 | 42 | Page 25/50 of damaged-badxref-classic.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref-classic | render_page mid, warm (p1 rendered first) | 35 ms | 181 | 181 | 182 | 37 | Page 25/50 of damaged-badxref-classic.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| badxref-classic | get_text, warm (p1 rendered first) | 86 ms | 181 | 212 | 212 | 58 | --- page 1 --- \| Section 1 |
| badxref-classic | split_document (10 parts) | 111 ms | 125 | 140 | 141 | 46 | Split damaged-badxref-classic.pdf into 10 part(s): \| [d2] damaged-badxref-classic-01.pdf (pages 1-5) |
| badxref-classic | merge_documents (file + itself) | 132 ms | 122 | 128 | 128 | 43 | Merged damaged-badxref-classic.pdf + damaged-badxref-classic.pdf → "merged.pdf" [d1] · 100 pages · 247.7 KB · unsaved ch |
| badxref-classic | rotate_pages | 45 ms | 126 | 127 | 129 | 39 | ✓ rotate all by 90° \| "damaged-badxref-classic.pdf" [d1] · 50 pages · 124.2 KB · unsaved changes (undo available) |
| badxref-classic | delete_pages | 54 ms | 127 | 127 | 131 | 39 | ✓ delete pages 1 \| "damaged-badxref-classic.pdf" [d1] · 49 pages · 122.5 KB · unsaved changes (undo available) |
| badxref-classic | optimize | 60 ms | 126 | 128 | 130 | 39 | ✓ optimize \| "damaged-badxref-classic.pdf" [d1] · 50 pages · 123 KB · unsaved changes (undo available) |
| badxref-classic | add_watermark | 95 ms | 125 | 136 | 137 | 42 | ✓ watermark "BENCHMARK" \| "damaged-badxref-classic.pdf" [d1] · 50 pages · 140.9 KB · unsaved changes (undo available) |
| badxref-classic | add_page_numbers | 94 ms | 125 | 134 | 138 | 41 | ✓ add page numbers \| "damaged-badxref-classic.pdf" [d1] · 50 pages · 138.3 KB · unsaved changes (undo available) |
| badxref-classic | redact page 1 (text query; area on images) | 1.1 s | 125 | 226 | 246 | 45 | ✓ redact 1 area(s) \| "damaged-badxref-classic.pdf" [d1] · 50 pages · 406.2 KB · unsaved changes (undo available) |
| badxref-classic | sign_pdf | 92 ms | 125 | 140 | 145 | 42 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| badxref-classic | save_pdf | 3 ms | 125 | 125 | 129 | 31 | Saved damaged-badxref-classic.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\545b8ba5 |
| badxref-classic | raw pdf-lib load | 12 ms | 124 | 127 | 127 | 34 | 50 pages |
| badxref-classic | raw pdf-lib load+save | 46 ms | 124 | 127 | 127 | 36 | 50 pages, 0.1 MB |
| badxref-classic | raw pdf.js text, all pages | 132 ms | 124 | 145 | 145 | 48 | 50 pages, 85910 chars |
| noeof | open_pdf | 44 ms | 123 | 126 | 126 | 40 | Opened "damaged-noeof.pdf" [d1] · 50 pages · 123.6 KB \| Title: Benchmark text |
| noeof | get_info | 11 ms | 125 | 125 | 128 | 34 | "damaged-noeof.pdf" [d1] · 50 pages · 123.6 KB \| PDF 1.7 · pages: A4 (50) |
| noeof | get_text | 144 ms | 123 | 172 | 172 | 58 | --- page 1 --- \| Section 1 |
| noeof | search_text | 1.0 s | 126 | 216 | 218 | 68 | 50 match(es) on page(s) 1(1), 2(1), 3(1), 4(1), 5(1), 6(1), 7(1), 8(1), 9(1), 10(1), 11(1), 12(1), 13(1), 14(1), 15(1),  |
| noeof | render_page p1 | 990 ms | 126 | 181 | 181 | 41 | Page 1/50 of damaged-noeof.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| noeof | render_page mid | 966 ms | 125 | 181 | 181 | 41 | Page 25/50 of damaged-noeof.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| noeof | render_page mid, warm (p1 rendered first) | 36 ms | 181 | 181 | 184 | 37 | Page 25/50 of damaged-noeof.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| noeof | get_text, warm (p1 rendered first) | 92 ms | 179 | 208 | 208 | 64 | --- page 1 --- \| Section 1 |
| noeof | split_document (10 parts) | 115 ms | 124 | 138 | 140 | 47 | Split damaged-noeof.pdf into 10 part(s): \| [d2] damaged-noeof-01.pdf (pages 1-5) |
| noeof | merge_documents (file + itself) | 126 ms | 122 | 127 | 127 | 42 | Merged damaged-noeof.pdf + damaged-noeof.pdf → "merged.pdf" [d1] · 100 pages · 247.7 KB · unsaved changes |
| noeof | rotate_pages | 33 ms | 125 | 126 | 128 | 39 | ✓ rotate all by 90° \| "damaged-noeof.pdf" [d1] · 50 pages · 124.2 KB · unsaved changes (undo available) |
| noeof | delete_pages | 50 ms | 125 | 125 | 127 | 38 | ✓ delete pages 1 \| "damaged-noeof.pdf" [d1] · 49 pages · 122.5 KB · unsaved changes (undo available) |
| noeof | optimize | 53 ms | 126 | 126 | 128 | 39 | ✓ optimize \| "damaged-noeof.pdf" [d1] · 50 pages · 123 KB · unsaved changes (undo available) |
| noeof | add_watermark | 86 ms | 127 | 137 | 138 | 42 | ✓ watermark "BENCHMARK" \| "damaged-noeof.pdf" [d1] · 50 pages · 140.9 KB · unsaved changes (undo available) |
| noeof | add_page_numbers | 84 ms | 125 | 137 | 138 | 43 | ✓ add page numbers \| "damaged-noeof.pdf" [d1] · 50 pages · 138.3 KB · unsaved changes (undo available) |
| noeof | redact page 1 (text query; area on images) | 1.2 s | 126 | 227 | 247 | 44 | ✓ redact 1 area(s) \| "damaged-noeof.pdf" [d1] · 50 pages · 406.2 KB · unsaved changes (undo available) |
| noeof | sign_pdf | 112 ms | 126 | 139 | 146 | 42 | ✓ Signed by CN=Bench Signer (field Signature1, ETSI.CAdES.detached, invisible) \| Note: self-signed certificate — reader |
| noeof | save_pdf | 3 ms | 125 | 125 | 128 | 31 | Saved damaged-noeof.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\53315748-fefe-4a84 |
| noeof | raw pdf-lib load | 21 ms | 123 | 126 | 126 | 34 | 50 pages |
| noeof | raw pdf-lib load+save | 53 ms | 123 | 125 | 125 | 36 | 50 pages, 0.1 MB |
| noeof | raw pdf.js text, all pages | 130 ms | 123 | 143 | 143 | 46 | 50 pages, 85910 chars |
| scan-5 | open_pdf | 13 ms | 123 | 133 | 133 | 31 | Opened "scan-5.pdf" [d1] · 5 pages · 1028 KB |
| scan-5 | render_page p1 | 929 ms | 124 | 198 | 202 | 34 | Page 1/5 of scan-5.pdf: 595x842 pt rendered at 827x1169px (1 pt = 1.389 px). |
| scan-5 | ocr (5 pages, tur+eng) | 8.1 s | 125 | 537 | 537 | 65 | ✓ OCR (tur+eng) \| "scan-5.pdf" [d1] · 5 pages · 1155 KB · unsaved changes (undo available) |
| scan-5 | save_pdf | 3 ms | 124 | 124 | 132 | 30 | Saved scan-5.pdf → C:\Users\User\AppData\Local\Temp\claude\s\630459062910\scratchpad\bench\out\e4c4a8a9-b6c6-45f5-9907-0 |

<!-- analysis -->
## Analysis

Written by hand from the run above. `node scripts/bench.mjs --report` rewrites the tables but keeps everything below
the `<!-- analysis -->` marker, so update this text when the numbers change.

**Summary.** Nothing timed out or ran out of memory. On text documents of up to 2000 pages, every tool finishes in
under 6 s and stays under 400 MB. The weak spots are (1) large files, where memory is a multiple of the file size and
`sign_pdf` is slow; (2) truncated files, which pdf-lib opens with pages silently missing and pdf.js refuses; and
(3) a fixed cost of about 0.8 s for the first pdf.js call in a process.

### What scales badly

| | 50 p | 500 p | 2000 p | per page at 2000 p |
| --- | ---: | ---: | ---: | ---: |
| open_pdf | 37 ms | 227 ms | 881 ms | 0.44 ms |
| any pdf-lib edit (rotate / delete / optimize) | 33–37 ms | 437–466 ms | 1.6–2.1 s | ~0.9 ms |
| add_watermark / add_page_numbers | 64–88 ms | 598–672 ms | 2.7 s | 1.35 ms |
| split_document (10 parts) | 98 ms | 1.1 s | 5.2 s | 2.6 ms |
| merge_documents (file + itself → 2× pages) | 90 ms | 855 ms | 4.3 s | 1.1 ms per output page |
| get_text (all pages) | 140 ms | 723 ms | 2.5 s | 1.25 ms |

- **Time grows linearly with page count.** No operation is worse than linear. But **every edit costs a full
  load + save of the whole document**. For example, `rotate_pages` on one page of a 2000-page file costs the same
  as rotating all 2000. An agent that makes 20 small edits to a 2000-page file spends about 40 s on serialisation alone.
- **Memory grows with file size, not with page count.** It reaches 6–8× the file size on large files.
  - For the 109 MB image PDF, `open_pdf` peaks at 779 MB (+657 MB). After that the process settles at 232 MB, so it holds about two copies of the file.
  - Every edit on that file peaks at about +218 MB: the old bytes stay in the undo history and the new bytes are a full second copy.
  - `merge_documents` of the file with itself peaks at 844 MB.
  - `sign_pdf` peaks at 728 MB (+496 MB).
  - Not measured, but visible in `Workspace`: undo keeps up to 40 full copies of the document (`maxHistory = 40`). On a 109 MB file, 40 edits could hold about 4.4 GB. Those are Buffers outside the V8 heap, so no heap limit stops them; RSS simply grows.
- **`sign_pdf` on large files is the slowest operation we measured:** 7.3 s for 109 MB, against 92 ms for 50 pages.
  `ops/sign.ts` hashes the signed byte range with node-forge's pure-JavaScript SHA-256 over a binary string
  (`pades.ts` `digest()`), at about 15 MB/s. Node's native `crypto.createHash` would take a fraction of a second for the same data.
- **Rendering a large image is slow every time.** `render_page` on a page holding a 2480×3508 JPEG takes 810 ms even
  with pdf.js warm, against 35–40 ms for a text page. pdf.js decodes the JPEG in JavaScript on every render.
  The cold first render takes 1.6 s.
- **Redaction is the heaviest edit.** It rasterises the affected page at 200 dpi. One page costs 1.1 s on 50 pages and 3.4 s on 2000 pages,
  where a pdf-lib round trip is added. Memory grows by +100 MB (text) or +394 MB (image page).
- **OCR:** 8.1 s for 5 pages (about 1.6 s per page at 150 dpi, tesseract.js `tur+eng`), with a 537 MB peak. That is the tesseract WASM worker.
- The `search_text` row for 2000 pages (1.5 s) stops at the default limit of 500 hits, which it reached on page 500.
  A search that has to scan every page would take about as long as `get_text` plus the cold start, about 3 s.

### Damaged files

| file | pdf-lib (open, edits, sign, save) | pdf.js (text, search, render, redact) |
| --- | --- | --- |
| `truncated70` (first 70 % of bytes) | **"Succeeds" with 37 of 50 pages, no warning.** `open_pdf` reports 37 pages; `rotate_pages`, `split_document`, `sign_pdf` and `save_pdf` all succeed and write a 37-page file. | **Fails: `Invalid PDF structure.`** for `get_text`, `search_text`, `render_page` and `redact`. |
| `badxref` (wrong `startxref`, xref stream) | works | works (rebuilds the xref) |
| `badxref-classic` (wrong `startxref`, classic table) | works | works |
| `noeof` (no `%%EOF`) | works | works |

- pdf-lib reads the file front to back and does not trust `startxref`, so a wrong offset or a missing `%%EOF` does no harm.
  pdf.js recovers from both as well. Timings on these files match the intact `text-50`, so recovery costs nothing measurable.
- **The truncated file is the real problem, and it is a correctness issue rather than a speed one.**
  - The two libraries disagree. Editing tools quietly keep the 37 pages pdf-lib could reach. Every viewing tool fails, and the agent gets no hint why.
  - `save_pdf` then writes a valid-looking 37-page PDF, so 13 pages are lost silently.
  - The same split would hit any file whose xref stream or page tree sits in the lost tail.
  - A repair step (qpdf --recover, or PDFium's own repair) would at least report the damage.
  - So would a pdf-lib vs pdf.js page-count check in `open_pdf`.

### Where the time goes

- **pdf-lib load + save is the price of every edit.**
  - On `text-2000`, `raw pdf-lib load+save` takes 1.6 s, and `rotate_pages` / `delete_pages` / `optimize` take 1.6–2.1 s.
  - The remainder is `Workspace.commit()` re-parsing the new bytes with pdf-lib just to count pages (`countPages`, about 0.3 s at 2000 pages).
  - For the image file, load + save is cheap (117 ms), because pdf-lib copies image streams without decoding them.
- **`open_pdf` parses the file three times.**
  - It costs 881 ms against 290 ms for one `raw pdf-lib load`.
  - Two full `PDFDocument.load` calls: `countPages` in `Workspace.add`, then `getInfo`.
  - Plus `countSignatures`, which latin1-decodes the whole file and runs a regex over it.
  - On the 109 MB file this is also where the +657 MB peak comes from.
- **pdf.js is the cost of reading.**
  - `get_text` matches `raw pdf.js text, all pages` almost exactly: 2.5 s vs 2.5 s at 2000 pages, about 1.25 ms per page. UstaPDF adds no overhead there.
  - pdf.js memory grows with pages read: +186 MB for all 2000.
- **About 0.75 s of cold start per process.**
  - The first `render_page`, `search_text` or `redact` in a process pays roughly 0.75 s: loading pdf.js, its standard fonts and the canvas.
  - Proof: `render_page mid` takes about 800 ms cold and 35–40 ms right after a first render, on 50, 500 and 2000 pages alike.
  - A long-running MCP server pays this once; the CLI and one-shot REST calls pay it every time.
  - Cached pdf.js documents are keyed by the bytes object, so the first engine call after each edit re-opens the document (`bytes.slice()` copy included).

### What this means for a native engine

- Speed on ordinary documents is not the main gap. 2000 pages in 2–5 s per operation is usable.
- The cases where a native engine (PDFium WASM) or a repair tool (qpdf) would clearly help:
  1. **Damaged files.** Truncated input causes silent page loss or a hard failure. This is the strongest case, and qpdf `--recover` alone would cover it.
  2. **Memory on large files.** Peaks of 6–8× the file size during open, merge and sign, plus undo copies.
     Much of this can be fixed without a new engine: one parse in `open_pdf`, a page count without a full load, and undo that stores diffs or spills to disk.
  3. **Large-image rendering:** about 0.8 s per page every time, where PDFium decodes JPEGs natively.
- The slow `sign_pdf` on large files is a hashing issue, not an engine issue: native `crypto` would fix it.
