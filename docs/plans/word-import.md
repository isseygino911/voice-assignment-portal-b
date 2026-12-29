# Word import: research for slice 6

From published docs and source, December 2026. Nothing here has been run.

**Goal:** editable copy as close to Word as we can, a read-only view of the original beside it, original always downloadable.

**Leading option**
- Read `.docx` with the parser in `@eigenpal/docx-editor-core` 1.9.0 (Apache-2.0, usable without its UI), then map the result onto `shared/schema.js`. Do not adopt its editor schema: its `insertion`/`deletion` marks clash with ours.
- Risk: 1.9.0 is abandoned and only compiled code was found. Fallback: CasualOffice/docs (Apache-2.0, readable), once its licence-header question (#387) is settled.
- Export by patching changed paragraphs into the original file, so untouched parts survive.
- Read-only view: LibreOffice through Gotenberg **8.34.0 or later** (earlier versions let crafted files fetch URLs), with no network access and macros off.

**Will not match Word:** line and page breaks, floating images, complex tables, footnote placement. Aptos, Word's current default font, has no free substitute we found.
**Free substitutes:** Liberation (Times New Roman, Arial, Courier New), Carlito (Calibri), Caladea (Cambria), Gelasio (Georgia).
**Outside history and suggestions at first:** headers, footers, footnotes. Show them read-only.

**Proposed test** on real essays, each with a PDF made by Word
- Text 100% identical after import.
- At least 98% of runs and paragraphs match on font, size, spacing, indent and numbering.
- Exported unedited, then with one word changed: Word opens it with no repair prompt and nothing else changed.

If text or export fails, stop and test the fallback.
