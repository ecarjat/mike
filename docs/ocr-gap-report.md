# OCR on Upload — Spec Gap Report

## What was implemented

| Spec item | Status |
|---|---|
| DB migration: `ocr_text`, `ocr_status`, `ocr_language` on `documents` | ✅ Done |
| DB migration: `last_ocr_language` on `user_profiles` | ✅ Done |
| `backend/src/lib/ocr.ts` — `runOcr(buf, language, maxPages)` | ✅ Done |
| Dockerfile: `poppler-utils` + `tesseract-ocr` + 9 language packs | ✅ Done |
| Upload handler: `pdfHasText` check → schedule OCR if empty | ✅ Done |
| Upload handler: `runAndStoreOcr` (fire-and-forget, non-blocking) | ✅ Done |
| Upload handler: `last_ocr_language` fire-and-forget update | ✅ Done |
| `loadSourceTexts`: priority chain (`ocr_text` → pdfjs → vision) | ✅ Done |
| `loadSourceTexts`: soft-warning cell when `ocr_status = pending/processing` | ✅ Done |
| `fetchSourceDocuments` SELECT includes `ocr_text`, `ocr_status` | ✅ Done |
| `GET /user/profile` returns `lastOcrLanguage` | ✅ Done |
| `MikeDocument` type: `ocr_status`, `ocr_language`, `ocr_text` | ✅ Done |
| `UserProfile` type and context: `lastOcrLanguage` | ✅ Done |
| `uploadProjectDocument` / `uploadStandaloneDocument`: `ocrLanguage` param | ✅ Done |
| OCR status badge (`OcrBadge`) in `FileDirectory.tsx` | ✅ Done |
| Language picker (staged upload) in `AddDocumentsModal.tsx` | ✅ Done |
| Language picker (staged upload) in `AddNewTRModal.tsx` | ✅ Done |

## Gaps and deviations from spec

### 1. OCR badge on document cards in `ProjectPage.tsx`
**Status**: Implemented. `OcrBadge` was extracted to `shared/OcrBadge.tsx` and added to both the tree view and search results doc rows in `ProjectPage.tsx`. Shows a spinner while scanning, warning icon on failure.

### 2. No "View OCR text" expandable section
**Spec**: A read-only expandable section in the document detail panel showing `ocr_text` for verification.
**Status**: Not implemented. There is no dedicated document detail panel in the current UI — the closest is the DocViewModal which renders the PDF/DOCX itself. Adding a text pane would require a non-trivial UI addition. Deferred.

### 3. No OCR status polling / Supabase Realtime
**Spec**: "The frontend polls the document record (or listens via Supabase Realtime) to update the badge when OCR completes."
**Status**: Not implemented. The badge reflects the `ocr_status` value as it was at the time the document list was loaded. After uploading a PDF, the badge will show "Scanning…" until the user closes and reopens the modal (which re-fetches the doc list). Polling or Realtime subscription was deferred; this is a UX improvement, not a correctness issue.

### 4. Multi-language selection not yet exposed in picker
**Spec**: "the user selects multiple languages from the picker; they are joined with `+`".
**Status**: The picker is a single-select `<select>` element. Multi-language (`fra+eng`) requires a multi-select or tag-input component. Deferred for a future iteration. All backend infrastructure supports `+`-joined codes already.

### 5. `pdfHasText` samples only first 5 pages
**Spec**: implied full document scan.
**Status**: For performance, `pdfHasText` checks the first 5 pages. A legal document with a cover image followed by a text body would incorrectly trigger OCR. This is acceptable as a first approximation; the fallback vision path still works in all cases. A configurable `textCheckPages` env var could tune this.

### 6. OCR runs even when `pdftoppm`/`tesseract` are not installed (dev machines)
**Spec**: system packages in Dockerfile, but local dev doesn't run Docker.
**Status**: If the binaries are absent, `runAndStoreOcr` will set `ocr_status = 'failed'` and log the error. The upload itself succeeds, and the vision fallback path remains active. No dev-only graceful skip.

### 7. `last_ocr_language` updated even when document has text
**Spec**: update only "whenever the user uploads a document with a non-default language".
**Status**: `last_ocr_language` is only updated when OCR is scheduled (i.e., the PDF had no text), so this is correct. If the PDF has a text layer, no OCR is scheduled and no language update occurs.

### 8. `UploadNewVersionModal` — implemented after initial gap report
Version uploads now also schedule OCR and include a language picker. When the staged file is a PDF, the picker appears inline in the modal body (above the footer). On save, `ocr_language` is sent as a form field; the backend runs `pdfHasText` and fires `runAndStoreOcr` if the new version has no text layer. Uploading a version with a text layer also clears any previous `ocr_text`/`ocr_status` from the prior version.
