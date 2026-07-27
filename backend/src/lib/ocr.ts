import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { uploadFile, pdfStorageKey } from "./storage";
import { createServerSupabase } from "./supabase";

const execFileAsync = promisify(execFile);
// Mike's current document set is predominantly English/French. Callers may
// provide another installed Tesseract language (or a '+'-joined combination).
const DEFAULT_LANGUAGE = "eng+fra";
const DEFAULT_MAX_PAGES = 250;

export type OcrStatus = "pending" | "processing" | "done" | "failed";

export interface OcrResult {
  text: string;
  searchablePdf: Buffer;
  pages: number;
}

export function normalizeOcrLanguage(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  if (!candidate) return DEFAULT_LANGUAGE;
  if (!/^[a-z0-9_-]+(?:\+[a-z0-9_-]+){0,4}$/i.test(candidate)) {
    return DEFAULT_LANGUAGE;
  }
  return candidate;
}

/**
 * Detect whether a PDF lacks usable, selectable document text. A watermark is
 * not enough: it must contain substantial text on a majority of pages.
 */
export async function pdfNeedsOcr(pdfBuffer: Buffer): Promise<boolean> {
  try {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs" as string);
    const pdf = await (pdfjsLib as unknown as {
      getDocument: (options: unknown) => {
        promise: Promise<{
          numPages: number;
          getPage: (page: number) => Promise<{
            getTextContent: () => Promise<{ items: { str?: string }[] }>;
          }>;
        }>;
      };
    }).getDocument({ data: new Uint8Array(pdfBuffer), verbosity: 0 }).promise;

    let meaningfulPages = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const text = (await page.getTextContent()).items
        .map((item) => item.str ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const words = text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
      const letters = text.match(/\p{L}/gu)?.length ?? 0;
      if (words >= 20 && letters >= 120) meaningfulPages += 1;
    }

    return meaningfulPages < Math.max(1, Math.ceil(pdf.numPages * 0.6));
  } catch (error) {
    console.warn("[ocr] unable to inspect PDF text; OCR will run", error);
    return true;
  }
}

function canonicalizeSidecarText(sidecar: string): { text: string; pages: number } {
  const pages = sidecar.replace(/\r\n?/g, "\n").split("\f");
  if (pages.length > 1 && !pages.at(-1)?.trim()) pages.pop();
  const text = pages
    .map(
      (page, index) =>
        `## Page ${index + 1}\n\n${page.trim() || "[No OCR text detected on this page]"}`,
    )
    .join("\n\n");
  return { text, pages: pages.length };
}

/** Run OCRmyPDF once, retaining a canonical sidecar text file for review. */
export async function runOcr(
  pdfBuffer: Buffer,
  language: string,
): Promise<OcrResult> {
  const temporaryDirectory = path.join(os.tmpdir(), `mike-ocr-${randomUUID()}`);
  const inputPath = path.join(temporaryDirectory, "source.pdf");
  const outputPath = path.join(temporaryDirectory, "searchable.pdf");
  const sidecarPath = path.join(temporaryDirectory, "source.txt");

  await fs.mkdir(temporaryDirectory, { recursive: true });
  try {
    await fs.writeFile(inputPath, pdfBuffer);
    await execFileAsync(
      "ocrmypdf",
      [
        "--force-ocr",
        "--rotate-pages",
        "--deskew",
        "--output-type",
        "pdf",
        "--language",
        normalizeOcrLanguage(language),
        "--sidecar",
        sidecarPath,
        inputPath,
        outputPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    const [sidecar, searchablePdf] = await Promise.all([
      fs.readFile(sidecarPath, "utf8"),
      fs.readFile(outputPath),
    ]);
    const canonical = canonicalizeSidecarText(sidecar);
    if (!canonical.text.trim()) throw new Error("OCR produced no canonical text");
    return { ...canonical, searchablePdf };
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

type SupabaseDb = ReturnType<typeof createServerSupabase>;

export async function scheduleDocumentOcr(params: {
  documentId: string;
  userId: string;
  pdfBuffer: Buffer;
  language?: unknown;
  db: SupabaseDb;
}): Promise<void> {
  const language = normalizeOcrLanguage(params.language);
  const { error } = await params.db
    .from("documents")
    .update({
      ocr_status: "pending",
      ocr_text: null,
      ocr_language: language,
      ocr_pages_done: 0,
      ocr_pdf_storage_path: null,
    })
    .eq("id", params.documentId);
  if (error) throw new Error(error.message);

  void processDocumentOcr({ ...params, language }).catch((ocrError) => {
    console.error(`[ocr] failed for document ${params.documentId}`, ocrError);
  });
}

async function processDocumentOcr(params: {
  documentId: string;
  userId: string;
  pdfBuffer: Buffer;
  language: string;
  db: SupabaseDb;
}): Promise<void> {
  try {
    const { error: processingError } = await params.db
      .from("documents")
      .update({ ocr_status: "processing" })
      .eq("id", params.documentId);
    if (processingError) throw new Error(processingError.message);

    const result = await runOcr(params.pdfBuffer, params.language);
    if (result.pages > DEFAULT_MAX_PAGES) {
      throw new Error(`OCR output has ${result.pages} pages; limit is ${DEFAULT_MAX_PAGES}`);
    }

    const searchablePdfPath = pdfStorageKey(
      params.userId,
      params.documentId,
      "ocr-searchable",
    );
    await uploadFile(
      searchablePdfPath,
      result.searchablePdf.buffer.slice(
        result.searchablePdf.byteOffset,
        result.searchablePdf.byteOffset + result.searchablePdf.byteLength,
      ) as ArrayBuffer,
      "application/pdf",
    );

    const { error: completeError } = await params.db
      .from("documents")
      .update({
        ocr_status: "done",
        ocr_text: result.text,
        ocr_pages_done: result.pages,
        ocr_pdf_storage_path: searchablePdfPath,
      })
      .eq("id", params.documentId);
    if (completeError) throw new Error(completeError.message);
  } catch (error) {
    const { error: failedError } = await params.db
      .from("documents")
      .update({ ocr_status: "failed" })
      .eq("id", params.documentId);
    if (failedError) console.error("[ocr] failed to record OCR failure", failedError);
    throw error;
  }
}
