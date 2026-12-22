# Performance

How long everyday operations take as documents grow. Measure again with `npm run bench`
(all four sizes, about a minute) or `npm run bench -- 10 100` for chosen sizes.

## Tools (MCP server, CLI, REST)

Measured on 22 December 2026 with text documents (a heading and 34 lines on every A4 page).

UstaPDF 0.3.0 (3a80bb5), Node v24.18.0, Intel(R) Core(TM) Ultra 9 275HX, 68 GB RAM. Seconds; memory at the end 1505 MB.

| Operation | 10 pages | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|---:|
| File size | 0.0 MB | 0.2 MB | 2.1 MB | 10.3 MB |
| Open | 0.023 | 0.13 | 0.53 | 1.07 |
| Read the text of one page | 0.002 | 0.001 | 0.001 | 0.002 |
| Search every page | 0.012 | 0.091 | 1.18 | 6.45 |
| Show one page (picture) | 0.054 | 0.053 | 0.065 | 0.065 |
| Change a word on one page | 0.033 | 0.027 | 0.11 | 0.50 |
| Number every page | 0.003 | 0.018 | 0.25 | 1.76 |
| Rotate every page | 0.002 | 0.006 | 0.10 | 0.70 |
| Delete one page | 0.002 | 0.007 | 0.11 | 0.61 |
| Undo | 0.000 | 0.000 | 0.003 | 0.006 |
| Save | 0.002 | 0.011 | 0.003 | 0.006 |

## Editor (browser)

The same kind of document dropped into the editor in Chrome, window 1440 × 900.

| | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|
| First page on screen | 0.32 s | 0.71 s | 2.6 s |
| Jump to the last page | 0.31 s | 0.31 s | 0.31 s |
| Memory used by the page | 21 MB | 34 MB | 401 MB |

## What the numbers say

- Reading and showing a page does not depend on the length of the document.
- Edits stay under a second up to 5,000 pages, except numbering every page (1.8 s).
- Searching every page is the slow one: 6 seconds at 5,000 pages. The time goes into reading the
  text of each page.
- Opening reads the text of up to 300 pages to find scanned ones, which is most of the opening time
  of a 1,000-page document.
- Not measured here: scanned documents (OCR takes about 2 to 5 seconds a page), documents with
  many pictures, and the desktop and Android apps.

## What changed

Version 0.3.0 took 11 seconds to delete one page of a 5,000-page document and 7.5 seconds to number
its pages. Most of that was not work: the PDF library pauses with a timer after every 100 objects it
reads and every 50 it writes. With the pauses 5,000 objects apart, the same edits take 0.6 and 1.8
seconds, and edits on a 100-page document went from about 0.2 s to under 0.02 s.
