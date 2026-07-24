import { execFile } from "child_process";
import { promisify } from "util";
import * as os from "os";
import * as fs from "fs/promises";
import * as path from "path";
import { randomUUID } from "crypto";

const execFileAsync = promisify(execFile);

export interface OcrResult {
    text: string;
    searchablePdf: Buffer | null;
}

/**
 * Run Tesseract OCR on a PDF buffer.
 *
 * Shells out to pdftoppm (poppler-utils) to render pages to PNG at 300 DPI,
 * then to tesseract for each page (producing both txt and pdf output).
 * Page PDFs are merged with pdfunite into a single searchable PDF.
 *
 * @param language  Tesseract language code(s), e.g. "eng", "fra", "fra+eng"
 * @param maxPages  Maximum number of pages to process
 */
export async function runOcr(
    pdfBuffer: Buffer,
    language: string,
    maxPages: number,
    onPageDone?: (pagesDone: number, totalPages: number) => void,
): Promise<OcrResult> {
    const tmpDir = path.join(os.tmpdir(), `ocr-${randomUUID()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    const inputPdf = path.join(tmpDir, "input.pdf");
    const pagePrefix = path.join(tmpDir, "page");

    try {
        await fs.writeFile(inputPdf, pdfBuffer);

        // Render PDF pages to PNG at 300 DPI, up to maxPages
        await execFileAsync("pdftoppm", [
            "-r", "300",
            "-png",
            "-l", String(maxPages),
            inputPdf,
            pagePrefix,
        ]);

        // Collect and sort PNGs by page number
        const allFiles = await fs.readdir(tmpDir);
        const pngFiles = allFiles
            .filter((f) => f.endsWith(".png"))
            .map((f) => {
                const m = f.match(/-(\d+)\.png$/);
                return { name: f, n: m ? parseInt(m[1], 10) : 0 };
            })
            .sort((a, b) => a.n - b.n)
            .map((item) => item.name);

        const pages: string[] = [];
        for (let i = 0; i < pngFiles.length; i++) {
            const imgPath = path.join(tmpDir, pngFiles[i]);
            const outBase = path.join(tmpDir, `out-${i}`);
            // Output both plain text and PDF (invisible text layer over image)
            await execFileAsync("tesseract", [
                imgPath,
                outBase,
                "-l", language,
                "--psm", "3",
                "txt", "pdf",
            ]);
            const text = (
                await fs.readFile(`${outBase}.txt`, "utf8")
            ).trim();
            if (text) pages.push(`## Page ${i + 1}\n\n${text}`);
            onPageDone?.(i + 1, pngFiles.length);
        }

        // Merge per-page PDFs into one searchable PDF
        let searchablePdf: Buffer | null = null;
        try {
            const pagePdfs = pngFiles.map((_, i) => path.join(tmpDir, `out-${i}.pdf`));
            const mergedPath = path.join(tmpDir, "searchable.pdf");
            await execFileAsync("pdfunite", [...pagePdfs, mergedPath]);
            searchablePdf = await fs.readFile(mergedPath);
        } catch (err) {
            console.warn("[ocr] searchable PDF merge failed:", err);
        }

        return { text: pages.join("\n\n"), searchablePdf };
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
}
