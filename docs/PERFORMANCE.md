# Performance

How long everyday operations take as documents grow. Measure again with `npm run bench`
(all four sizes, about a minute) or `npm run bench -- 10 100` for chosen sizes.

## Tools (MCP server, CLI, REST)

Measured on 22 December 2026 with text documents (a heading and 34 lines on every A4 page).

UstaPDF 0.2.1 (42b5290), Node v24.18.0, Intel(R) Core(TM) Ultra 9 275HX, 68 GB RAM. Seconds; memory at the end 941 MB.

| Operation | 10 pages | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|---:|
| File size | 0.0 MB | 0.2 MB | 2.1 MB | 10.3 MB |
| Open | 0.017 | 0.066 | 0.21 | 3.05 |
| Read the text of one page | 0.002 | 0.001 | 0.002 | 0.002 |
| Search every page | 0.013 | 0.13 | 1.34 | 6.13 |
| Show one page (picture) | 0.050 | 0.064 | 0.064 | 0.052 |
| Change a word on one page | 0.045 | 0.18 | 0.62 | 2.78 |
| Number every page | 0.016 | 0.22 | 0.82 | 7.54 |
| Rotate every page | 0.015 | 0.24 | 0.53 | 11 |
| Delete one page | 0.016 | 0.077 | 0.45 | 11 |
| Undo | 0.000 | 0.000 | 0.001 | 0.009 |
| Save | 0.002 | 0.012 | 0.004 | 0.018 |

## Editor (browser)

The same kind of document dropped into the editor in Chrome, window 1440 × 900.

| | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|
| First page on screen | 0.22 s | 0.64 s | 2.9 s |
| Jump to the last page | 0.31 s | 0.31 s | 0.31 s |
| Memory used by the page | 19 MB | 121 MB | 429 MB |

## What the numbers say

- Reading and showing a page does not depend on the length of the document.
- Up to 1,000 pages every operation stays near or under a second.
- At 5,000 pages, operations that rewrite the document take 3 to 11 seconds, and they grow faster
  than the page count: deleting one page takes 0.45 s at 1,000 pages and 11 s at 5,000. Each edit
  parses and writes the whole file again; that is the place to look first.
- Not measured here: scanned documents (OCR takes about 2 to 5 seconds a page), documents with
  many pictures, and the desktop and Android apps.
