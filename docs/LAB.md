# The document lab

The lab answers one question after every change: **did UstaPDF get worse at anything?** It makes
documents whose right answer is known, runs UstaPDF on them, and compares. A change that makes a
document come out worse than before fails the build.

```
npm run lab                       every document (220; about a minute)
npm run lab -- --quick            what runs on every change (108 documents, 20 seconds)
npm run lab -- --only table,order
npm run lab -- --id scan-pale     documents whose id contains this
npm run lab -- --update-baseline  keep the scores as the new baseline
npm run lab -- --real <folder>    your own PDFs
npm run lab -- --doclaynet <folder>
npm run lab:min -- <file.pdf> --check <what>     make a failing document small
```

## 1. Documents with a written answer

`packages/mcp/lab/gen.ts` draws the documents. While it draws, it writes down what is true of the
document: which pages are scans, in which order the paragraphs are read, what stands in every table
cell. `score.ts` asks UstaPDF and counts. Nothing is estimated, and a document's score is the lowest
of its parts, so one wrong aspect cannot hide behind the others.

| Question | What is varied | Counted |
|---|---|---|
| Scanned pages found | 6 to 1,000 pages; scans at the start, middle, end, twenty spread out; pale scans; one line of writing; empty pages; scans with a page number added as text; picture pages with a title, which are not scans | pages named right |
| Reading order and headings | 1, 2 and 3 columns; a side note in larger type beside the text; four fonts; with and without headings | words kept; parts in another place; paragraphs in one piece; headings, in Markdown, Word and HTML |
| Tables | ruled and without rules; a header cell over several columns; two-word cells; numbers set at the right | rows that come out cell for cell |
| Text read and searched | six fonts (three with Turkish letters) at 7 to 14 pt | words read; a phrase found as often as it was written |
| Edits change only their place | replace, add text, page numbers, redact, highlight, white-out | pixels changed outside the edited place |
| Turned pages and text | pages turned 90°, 180°, 270°; text turned on an upright page | words read; the reported place has the writing in it |
| Boxes of printed forms | dark and pale borders; text boxes and check boxes | boxes found |
| Words recognised (OCR) | four fonts, scanned at 150 dpi | words recognised |

A document's id is its seed: `table-ruled-span-helvetica-3x5` is the same document on every computer.
A document that does not come out right is written to `packages/mcp/lab/out/failed` with its answer.

**Known limits.** Some documents ask for something UstaPDF cannot do yet. They are marked in the
generator with the limit in words, they score what they score, and they stay in the table: a limit
that is written down and measured is a task, not a surprise. The first two were solved in 0.5.1
(scans with a page number written on them; redaction that turned the whole page into a picture);
none is open today.

**The baseline.** `packages/mcp/lab/baseline.json` holds every document's score. A run fails when a
document scores lower than its baseline. When a change makes documents better, `--update-baseline`
keeps the gain, and the next change cannot lose it.

## 2. Real documents

Made documents share the maker's assumptions. Real ones do not.

**Your own PDFs** (`--real <folder>`). Nobody wrote down their answers, so they are held to what must
be true of any document: it opens; saving it changes no page; converting it keeps its words; page
numbers change only the foot of the page. Where a conversion puts text in another order than the PDF
stores it, the report says so: the order is then to be looked at, not known to be wrong. A file
`<name>.truth.json` next to a PDF adds a written answer (`{ "scanned": [2, 7] }`). The folder is read
where it is; nothing is copied into the repository or sent anywhere.

**DocLayNet** (`--doclaynet <folder>`): pages of annual reports, manuals, patents, laws, tenders and
scientific articles on which people marked titles, section headings and tables
([IBM, CDLA-Permissive-1.0](https://github.com/DS4SD/DocLayNet)). The 804-page subset
[DocLayNet-small](https://huggingface.co/datasets/pierreguillou/DocLayNet-small) (380 MB) is enough;
unpack it and give its folder. It is not part of the repository. Measured on 23 December 2026:

| Measure | 0.4.1 | now |
|---|---:|---:|
| Marked headings that UstaPDF made headings | 61.9% | 62.4% |
| UstaPDF's headings that are marked as headings | 53.9% | 52.6% |
| Pages with a marked table where a table was found | 91.3% | 91.3% |
| Pages where a table was found that have a marked table | 46.4% | 47.7% |
| Marked words that are in the Markdown | 96.5% | 96.5% |

These figures are far below the made documents', and that is their use: headings in patents and
scientific articles are mostly missed (10% and 15%), and on every second page where UstaPDF finds
a table there is none (formulas, lists with their markers set apart, columns of a form). DocLayNet
has no reading order, so the gain in reading columns and side notes does not show in it.

[OmniDocBench](https://github.com/opendatalab/OmniDocBench) has reading order and table structure,
but its licence allows research only (CC BY-NC); it is not used here.

## 3. Making a failing document small

```
npm run lab:min -- report.pdf --check moved:docx
```

takes away what the problem does not need: pages by halves, then on each page that is left its notes
and fields, then its writing, pictures and drawings one operator at a time. After every step the check
runs again, and a step that makes the problem go away is undone. `--check` says when the problem is
there: `moved[:md|docx|html]`, `lost[:md|docx|html]`, `error:<tool>[:<json arguments>]`, or a file
`check.mjs` with `export default async ({ bytes, ctx, callTool, open }) => true`. A 40-page document
whose problem sits on one page comes back as that page; a page with 90 drawn pieces of which two
matter comes back with two. The small document then goes into the generator or the test suite.

## 4. How a finding becomes a test

1. The lab, a real document or a user shows something wrong.
2. `lab:min` makes it small.
3. The cause is fixed in the code, not in the measure.
4. The case is added to `gen.ts` (a new variation) or to `packages/mcp/test/run.ts`.
5. `npm run lab -- --update-baseline` keeps the gain.

The first runs of the lab found five things this way, all fixed in the same change: a table whose
headings stand left over numbers at the right came out with twice its columns; a table with long
cells was cut in two as if it were a two-column page; columns were lost as soon as a line of one
column stood where the neighbour had none; a side note set with another line spacing was woven
into the text beside it; and text set large over several lines (a pulled quotation) became headings.
