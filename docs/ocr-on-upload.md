# OCR on Upload

## Goal

Automatically extract text from scanned PDFs (image-only, no text layer) at upload time, store the result alongside the document, and use it transparently during tabular review — enabling all LLM providers to process scanned documents, not just Gemini and Claude.

## Problem

PDFs produced by scanning a physical document contain no embedded text. `pdfjs-dist` extraction returns empty strings for every page. The current workaround sends raw PDF bytes to Gemini or Claude via their native vision APIs, but OpenAI models cannot process scanned PDFs at all, and the vision path adds latency on every tabular review run even when the same document is reviewed multiple times.

## Proposed Solution

Run OCR once at upload time using a local toolchain (poppler + Tesseract). Store the resulting text in the `documents` table. `loadSourceTexts` reads it from the database on every subsequent use, skipping both pdfjs extraction and the LLM vision path.

## Scope

- Read-only: no UI to edit the OCR output (can be added later)
- No manual re-trigger button (can be added later)
- OCR runs asynchronously after upload returns, so it does not block the upload response
- Only applies to PDFs where pdfjs extraction yields no text

## Architecture

### 1. Database Migration

Add two columns to `documents`:

```sql
ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS ocr_text    TEXT,
  ADD COLUMN IF NOT EXISTS ocr_status  TEXT;
  -- ocr_status values:
  --   NULL        document does not need OCR (has a text layer, or is not a PDF)
  --   'pending'   OCR has been scheduled but not started
  --   'processing' OCR is running
  --   'done'      ocr_text is populated and ready
  --   'failed'    OCR was attempted but failed (ocr_text remains NULL)
```

### 2. OCR Library (`backend/src/lib/ocr.ts`)

Responsible for converting a PDF buffer to a plain-text string.

**Dependencies to add:**
- `tesseract.js` — pure-JS OCR engine, no system binary needed for OCR itself
- `poppler-utils` — system package in Dockerfile (`apt-get install -y poppler-utils`) for `pdftoppm`, which renders PDF pages to high-resolution PNGs

**Algorithm:**

```
runOcr(pdfBuffer: Buffer): Promise<string>

1. Write buffer to a temp file (e.g. /tmp/<uuid>.pdf)
2. Shell out: pdftoppm -r 300 -png <input.pdf> <output-prefix>
   → produces <output-prefix>-1.png, -2.png, etc.
3. For each page PNG, in order:
   a. Read image buffer
   b. Run Tesseract.js: recognize(imageBuffer, 'eng')
   c. Append "## Page N\n\n<text>\n\n" to accumulator
4. Delete temp directory
5. Return concatenated text
```

Language defaults to English (`'eng'`). Can be made configurable later via user settings if multilingual documents are needed.

### 3. Upload Integration (`backend/src/routes/documents.ts`)

Inside `handleDocumentUpload`, after pdfjs extraction and page count:

```
if fileType === 'pdf' AND pdfjs_text is empty:
    update documents SET ocr_status = 'pending' WHERE id = docId
    fire-and-forget: runAndStoreOcr(docId, pdfBuffer)
    // do NOT await — return upload response immediately
```

`runAndStoreOcr` (private helper in `documents.ts`):

```
1. UPDATE documents SET ocr_status = 'processing'
2. text = await runOcr(buf)
3. UPDATE documents SET ocr_text = text, ocr_status = 'done'
   on error: UPDATE documents SET ocr_status = 'failed'
```

The document reaches `status = 'ready'` regardless of OCR completion. OCR status is tracked separately.

### 4. Source Text Loading (`backend/src/routes/tabular.ts`)

`loadSourceTexts` reads `ocr_text` and `ocr_status` from the document record alongside the existing fields.

Priority chain for text resolution:

| Priority | Condition | Action |
|---|---|---|
| 1 | `document.ocr_text` is set | Use it directly, skip pdfjs |
| 2 | pdfjs extracts non-empty text | Use pdfjs result |
| 3 | PDF is image-only, `ocr_status = 'pending'` or `'processing'` | Return a soft warning cell: "OCR is still running, try again shortly" |
| 4 | PDF is image-only, `ocr_status = 'failed'` or no status | Store `rawPdfBase64`, use LLM vision path (Gemini/Claude only) |

The vision path in `queryGeminiAllColumns` remains as a last resort for documents where OCR failed or was not attempted.

### 5. Frontend — OCR Status Badge

Show a small status indicator on document cards and in the document picker inside the tabular review modal.

| `ocr_status` | Display |
|---|---|
| `'pending'` or `'processing'` | Spinning indicator + "Scanning…" |
| `'done'` | No badge (transparent, text available) |
| `'failed'` | Warning icon + "OCR failed" tooltip |
| `NULL` | Nothing (document has a text layer) |

The frontend polls the document record (or listens via Supabase Realtime on the `documents` table) to update the badge when OCR completes.

A "View OCR text" expandable section on the document detail panel shows the raw `ocr_text` for verification, read-only.

## File Checklist

| File | Change |
|---|---|
| `supabase/migrations/<timestamp>_ocr_columns.sql` | New migration: add `ocr_text`, `ocr_status` to documents |
| `backend/src/lib/ocr.ts` | New: `runOcr(buf)` |
| `backend/src/routes/documents.ts` | Detect need, set pending, fire-and-forget `runAndStoreOcr` |
| `backend/src/routes/tabular.ts` | `loadSourceTexts`: read `ocr_text` first |
| `frontend/src/app/lib/mikeApi.ts` | Add `ocrText`, `ocrStatus` to document type |
| `frontend/src/app/components/projects/ProjectPage.tsx` | OCR status badge on document cards |
| `frontend/src/app/components/tabular/AddNewTRModal.tsx` | OCR status badge in document picker |
| `Dockerfile` (backend) | `apt-get install -y poppler-utils` |

## Open Questions

- **Language**: Tesseract defaults to English. Sufficient for now; add a language field to `user_profiles` later if French/German documents need support.
- **Page limit**: OCR should respect the same `tabular_max_pages` limit to avoid running Tesseract on 500-page documents. If `numPages > tabular_max_pages`, OCR only the first N pages.
- **Large files**: A 100-page high-res scan may take 2–3 minutes. This is acceptable as a background task but should be monitored. If it becomes a bottleneck, move OCR to a dedicated worker process.
