# Performance

How long everyday operations take as documents grow. Measure again with `npm run bench`
(all four kinds and sizes, about five minutes) or `npm run bench -- 10 100` for chosen sizes.

## Tools (MCP server, CLI, REST)

Measured on 23 December 2026 with four kinds of document. The last three go up to 1,000 pages: every
page is its own picture, as a scanner gives them.

UstaPDF 0.4.1, Node v24.18.0, Intel(R) Core(TM) Ultra 9 275HX, 68 GB RAM. Seconds; memory at the end 4313 MB.

### Text documents

A heading and 34 lines on every A4 page.

| Operation | 10 pages | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|---:|
| File size | 0.0 MB | 0.2 MB | 2.1 MB | 10.3 MB |
| Open | 0.050 | 0.25 | 2.32 | 12 |
| Read the text of one page | 0.004 | 0.003 | 0.002 | 0.002 |
| Search every page | 0.037 | 0.23 | 2.16 | 10 |
| Show one page (picture) | 0.073 | 0.073 | 0.076 | 0.068 |
| Change a word on one page | 0.054 | 0.051 | 0.22 | 1.11 |
| Number every page | 0.004 | 0.021 | 0.25 | 1.50 |
| Rotate every page | 0.003 | 0.012 | 0.12 | 0.66 |
| Delete one page | 0.002 | 0.008 | 0.12 | 0.63 |
| Undo | 0.000 | 0.000 | 0.002 | 0.009 |
| Save | 0.003 | 0.003 | 0.004 | 0.008 |

### Scanned documents

Every page is one picture (JPEG, 100 dpi) and has no text.

| Operation | 10 pages | 100 pages | 1,000 pages |
|---|---:|---:|---:|
| File size | 2.0 MB | 20.3 MB | 206.1 MB |
| Open | 0.37 | 1.38 | 2.04 |
| Show one page (picture) | 0.13 | 0.11 | 0.14 |
| Recognise the text of one scanned page (OCR) | 2.77 | 2.76 | 5.06 |
| Number every page | 0.007 | 0.040 | 1.72 |
| Rotate every page | 0.007 | 0.039 | 1.07 |
| Delete one page | 0.006 | 0.043 | 1.10 |
| Undo | 0.001 | 0.006 | 0.16 |
| Save | 0.008 | 0.017 | 0.61 |

### Mixed documents

Text pages, every tenth page a scan.

| Operation | 10 pages | 100 pages | 1,000 pages |
|---|---:|---:|---:|
| File size | 0.2 MB | 2.2 MB | 22.6 MB |
| Open | 0.11 | 0.62 | 4.11 |
| Read the text of one page | 0.005 | 0.001 | 0.001 |
| Search every page | 0.027 | 0.27 | 2.13 |
| Show one page (picture) | 0.087 | 0.14 | 0.14 |
| Recognise the text of one scanned page (OCR) | 3.45 | 4.32 | 3.23 |
| Change a word on one page | 0.051 | 0.11 | 0.41 |
| Number every page | 0.004 | 0.025 | 0.39 |
| Rotate every page | 0.027 | 0.019 | 0.16 |
| Delete one page | 0.004 | 0.021 | 0.17 |
| Undo | 0.000 | 0.001 | 0.012 |
| Save | 0.002 | 0.008 | 0.045 |

### Documents with many pictures

Text pages with a different half-page picture on each.

| Operation | 10 pages | 100 pages | 1,000 pages |
|---|---:|---:|---:|
| File size | 2.0 MB | 20.5 MB | 208.0 MB |
| Open | 0.045 | 0.36 | 3.85 |
| Read the text of one page | 0.003 | 0.003 | 0.003 |
| Search every page | 0.036 | 0.27 | 3.22 |
| Show one page (picture) | 0.13 | 0.12 | 0.15 |
| Change a word on one page | 0.13 | 0.19 | 1.14 |
| Number every page | 0.008 | 0.97 | 0.87 |
| Rotate every page | 0.007 | 0.098 | 0.66 |
| Delete one page | 0.007 | 0.057 | 0.69 |
| Undo | 0.001 | 0.007 | 0.094 |
| Save | 0.003 | 0.015 | 0.097 |

## Editor (browser)

Text documents dropped into the editor in Chrome, window 1440 × 900 (measured with 0.3.0).

| | 100 pages | 1,000 pages | 5,000 pages |
|---|---:|---:|---:|
| First page on screen | 0.32 s | 0.71 s | 2.6 s |
| Jump to the last page | 0.31 s | 0.31 s | 0.31 s |
| Memory used by the page | 21 MB | 34 MB | 401 MB |

## What the numbers say

- Reading and showing a page does not depend on the length of the document, nor on its kind.
- Edits on text stay under a second up to 1,000 pages, and up to 5,000 pages except numbering
  every page (1.5 s). On 1,000 pages that are pictures (200 MB) the same edits take one to two
  seconds, and vary from run to run by a factor of two.
- Opening reads the text of every page to find scanned ones, so it takes as long as a search:
  2 seconds for 1,000 text pages, 12 seconds for 5,000. Up to 0.4.0 at most 300 pages were read
  (1 second for 5,000 pages), and a scanned page between them was missed. The editor reads the
  first 300 pages when it opens a document and the others afterwards, so the first page is on
  screen as fast as before.
- Searching every page is the other slow one: 10 seconds at 5,000 pages. The time goes into
  reading the text of each page.
- Recognising a scanned page (OCR) takes 3 to 5 seconds and is by far the slowest step with scans.
- Pictures make the file a hundred times larger (200 MB at 1,000 pages); edits get several times
  slower, not a hundred times.
- Not measured here: the editor table below is from 0.3.0 and has text documents only; the desktop
  and Android apps; documents of more than 1,000 scanned pages.

## What changed

Version 0.3.0 took 11 seconds to delete one page of a 5,000-page document and 7.5 seconds to number
its pages. Most of that was not work: the PDF library pauses with a timer after every 100 objects it
reads and every 50 it writes. With the pauses 5,000 objects apart, the same edits take 0.6 and 1.8
seconds, and edits on a 100-page document went from about 0.2 s to under 0.02 s.
