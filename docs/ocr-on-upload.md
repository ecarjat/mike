# OCR on Upload

## Goal

Automatically extract text from scanned PDFs (image-only, no text layer) at upload time, store the result alongside the document, and use it transparently during tabular review — enabling all LLM providers to process scanned documents, not just Gemini and Claude.

## Problem

PDFs produced by scanning a physical document contain no embedded text. `pdfjs-dist` extraction returns empty strings for every page. The current workaround sends raw PDF bytes to Gemini or Claude via their native vision APIs, but OpenAI models cannot process scanned PDFs at all, and the vision path adds latency on every tabular review run even when the same document is reviewed multiple times.

## Proposed Solution

Run OCR once at upload time using a local toolchain (poppler + Tesseract). Store the resulting text in the `documents` table. `loadSourceTexts` reads it from the database on every subsequent use, skipping both pdfjs extraction and the LLM vision path.

## Scope

- Language is specified **per document** by the user at upload time — automatic detection is not feasible for scanned images (no text to analyse before OCR runs)
- Read-only: no UI to edit the OCR output (can be added later)
- No manual re-trigger button (can be added later)
- OCR runs asynchronously after upload returns, so it does not block the upload response
- Only applies to PDFs where pdfjs extraction yields no text

## Architecture

### 1. Database Migration

Add three columns to `documents`:

```sql
ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS ocr_text     TEXT,
  ADD COLUMN IF NOT EXISTS ocr_status   TEXT,
  ADD COLUMN IF NOT EXISTS ocr_language TEXT NOT NULL DEFAULT 'eng';
  -- ocr_status values:
  --   NULL         document does not need OCR (has a text layer, or is not a PDF)
  --   'pending'    OCR has been scheduled but not started
  --   'processing' OCR is running
  --   'done'       ocr_text is populated and ready
  --   'failed'     OCR was attempted but failed (ocr_text remains NULL)
  --
  -- ocr_language: Tesseract language code(s) for this document.
  --   Single language: 'eng', 'fra', 'deu'
  --   Multiple languages: 'fra+eng' (Tesseract '+' syntax)
  --   Stored on the document so re-running OCR later uses the same language.
  --   Common codes: eng, fra, deu, spa, ita, nld, por, ara, chi-sim, jpn
```

### 2. OCR Library (`backend/src/lib/ocr.ts`)

Responsible for converting a PDF buffer to a plain-text string.

**Dependencies to add:**
- `tesseract.js` — pure-JS OCR engine, no system binary needed for OCR itself
- `poppler-utils` — system package in Dockerfile (`apt-get install -y poppler-utils`) for `pdftoppm`, which renders PDF pages to high-resolution PNGs
- Tesseract language data packages in Dockerfile for each supported language (e.g. `tesseract-ocr-fra`, `tesseract-ocr-deu`, etc.)

**Algorithm:**

```
runOcr(pdfBuffer: Buffer, language: string, maxPages: number): Promise<string>

1. Write buffer to a temp file (e.g. /tmp/<uuid>.pdf)
2. Shell out: pdftoppm -r 300 -png -l <maxPages> <input.pdf> <output-prefix>
   → produces <output-prefix>-1.png, -2.png, … up to maxPages
3. For each page PNG, in order:
   a. Read image buffer
   b. Run Tesseract.js: recognize(imageBuffer, language)
      language may be a single code ('fra') or combined ('fra+eng')
   c. Append "## Page N\n\n<text>\n\n" to accumulator
4. Delete temp directory
5. Return concatenated text
```

### 3. Upload Flow — Language Selection

The upload modal (`AddDocumentModal` / drag-and-drop panel) gains a **Language** field:

- A searchable dropdown of supported Tesseract languages (display name + code)
- Default: the language of the most recently uploaded document by this user (stored in `user_profiles.last_ocr_language TEXT DEFAULT 'eng'`), so repeat uploaders don't have to re-select every time
- Only shown when the file is a PDF (other types are not OCR'd)
- The selected language is sent as `ocr_language` in the upload request body

The backend stores it on the document record immediately at insert time (before OCR runs), so it is available if OCR is re-triggered later.

`user_profiles.last_ocr_language` is updated whenever the user uploads a document with a non-default language, giving a lightweight "remember my last choice" UX without a dedicated settings page.

### 4. Upload Integration (`backend/src/routes/documents.ts`)

Inside `handleDocumentUpload`, after pdfjs extraction and page count:

```
if fileType === 'pdf' AND pdfjs_text is empty:
    language = req.body.ocr_language ?? 'eng'
    store language on document record
    update user_profiles SET last_ocr_language = language (fire-and-forget)
    update documents SET ocr_status = 'pending'
    fire-and-forget: runAndStoreOcr(docId, pdfBuffer, language, maxPages)
    // do NOT await — return upload response immediately
```

`runAndStoreOcr` (private helper in `documents.ts`):

```
1. UPDATE documents SET ocr_status = 'processing'
2. text = await runOcr(buf, language, maxPages)
3. UPDATE documents SET ocr_text = text, ocr_status = 'done'
   on error: UPDATE documents SET ocr_status = 'failed'
```

The document reaches `status = 'ready'` regardless of OCR completion. OCR status is tracked separately.

### 5. Source Text Loading (`backend/src/routes/tabular.ts`)

`loadSourceTexts` reads `ocr_text` and `ocr_status` from the document record alongside the existing fields.

Priority chain for text resolution:

| Priority | Condition | Action |
|---|---|---|
| 1 | `document.ocr_text` is set | Use it directly, skip pdfjs |
| 2 | pdfjs extracts non-empty text | Use pdfjs result |
| 3 | PDF is image-only, `ocr_status = 'pending'` or `'processing'` | Return a soft warning cell: "OCR is still running, try again shortly" |
| 4 | PDF is image-only, `ocr_status = 'failed'` or no status | Store `rawPdfBase64`, use LLM vision path (Gemini/Claude only) |

The vision path in `queryGeminiAllColumns` remains as a last resort for documents where OCR failed or was not attempted.

### 6. Frontend — OCR Status Badge

Show a small status indicator on document cards and in the document picker inside the tabular review modal.

| `ocr_status` | Display |
|---|---|
| `'pending'` or `'processing'` | Spinning indicator + "Scanning…" |
| `'done'` | No badge (transparent, text available) |
| `'failed'` | Warning icon + "OCR failed" tooltip |
| `NULL` | Nothing (document has a text layer) |

The frontend polls the document record (or listens via Supabase Realtime on the `documents` table) to update the badge when OCR completes.

A "View OCR text" expandable section on the document detail panel shows the raw `ocr_text` for verification, read-only.

## Supported Languages

The upload language picker shows a curated list. The Dockerfile installs the corresponding `tesseract-ocr-<lang>` package for each entry.

| Display name | Tesseract code |
|---|---|
| English | `eng` |
| French | `fra` |
| German | `deu` |
| Spanish | `spa` |
| Italian | `ita` |
| Dutch | `nld` |
| Portuguese | `por` |
| Arabic | `ara` |
| Chinese (Simplified) | `chi-sim` |
| Japanese | `jpn` |

Multi-language documents: the user selects multiple languages from the picker; they are joined with `+` (e.g. `fra+eng`) before being passed to Tesseract and stored on the document.

## File Checklist

| File | Change |
|---|---|
| `supabase/migrations/<timestamp>_ocr_columns.sql` | New migration: add `ocr_text`, `ocr_status`, `ocr_language` to `documents`; add `last_ocr_language` to `user_profiles` |
| `backend/src/lib/ocr.ts` | New: `runOcr(buf, language, maxPages)` |
| `backend/src/routes/documents.ts` | Read `ocr_language` from request, store on document, fire-and-forget `runAndStoreOcr` |
| `backend/src/routes/tabular.ts` | `loadSourceTexts`: read `ocr_text` first |
| `frontend/src/app/lib/mikeApi.ts` | Add `ocrText`, `ocrStatus`, `ocrLanguage` to document type |
| `frontend/src/app/components/projects/ProjectPage.tsx` | OCR status badge on document cards |
| `frontend/src/app/components/tabular/AddNewTRModal.tsx` | OCR status badge in document picker |
| Upload modal (wherever file upload UI lives) | Language picker field for PDF uploads |
| `Dockerfile` (backend) | `apt-get install -y poppler-utils tesseract-ocr tesseract-ocr-fra tesseract-ocr-deu tesseract-ocr-spa tesseract-ocr-ita tesseract-ocr-nld tesseract-ocr-por tesseract-ocr-ara tesseract-ocr-chi-sim tesseract-ocr-jpn` |

## Decisions

- **Language**: Per-document, selected at upload time. Auto-detection is not feasible — scanned images have no text before OCR runs, and Tesseract OSD only distinguishes scripts (Latin vs Arabic vs Han), not languages within a script. The upload modal shows a language picker; the user's last choice is remembered via `user_profiles.last_ocr_language`.
- **Page limit**: OCR respects `tabular_max_pages`. `pdftoppm` is called with `-l <maxPages>` so Tesseract never receives more pages than the review limit. This keeps OCR time bounded and consistent with the setting the user has already configured.
- **Large files**: Background task, no change to the upload response. Monitor in production; move to a dedicated worker only if it becomes a bottleneck.
