-- Add OCR fields to documents table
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
-- ocr_language: Tesseract language code(s), e.g. 'eng', 'fra', 'fra+eng'

-- Add user's last chosen OCR language for upload-time default
ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS last_ocr_language TEXT NOT NULL DEFAULT 'eng';
