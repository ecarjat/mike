ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS ocr_text TEXT,
  ADD COLUMN IF NOT EXISTS ocr_status TEXT,
  ADD COLUMN IF NOT EXISTS ocr_language TEXT,
  ADD COLUMN IF NOT EXISTS ocr_pages_done INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ocr_pdf_storage_path TEXT;

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS last_ocr_language TEXT NOT NULL DEFAULT 'eng+fra';
