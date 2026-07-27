import { Router, type Response } from "express";
import { requireAuth } from "../middleware/auth";
import { createServerSupabase } from "../lib/supabase";
import { downloadFile } from "../lib/storage";
import {
    attachActiveVersionPaths,
    loadActiveVersion,
} from "../lib/documentVersions";
import { docxToPdf, normalizeDocxZipPaths } from "../lib/convert";
import {
    isPresentationDocumentType,
    isSpreadsheetDocumentType,
    isWordDocumentType,
} from "../lib/documentTypes";
import { extractPresentationText } from "../lib/officeText";
import { spreadsheetToLLMText } from "../lib/spreadsheet";
import {
    AssistantStreamError,
    buildCancelledAssistantMessage,
    isAbortError,
    runLLMStream,
    stripTransientAssistantEvents,
    TABULAR_TOOLS,
    type ChatMessage,
    type TabularCellStore,
} from "../lib/chat";
import {
    completeText,
    providerForModel,
    streamClaudeMultimodal,
    streamChatWithTools,
    streamGeminiMultimodal,
    type GeminiUserPart,
    type Provider,
    type UserApiKeys,
} from "../lib/llm";
import { getUserModelSettings } from "../lib/userSettings";
import {
    checkProjectAccess,
    ensureReviewAccess,
    filterAccessibleDocumentIds,
} from "../lib/access";
import { safeErrorLog, safeErrorMessage } from "../lib/safeError";
import {
    findMissingUserEmails,
    loadProfileUsersByEmail,
} from "../lib/userLookup";

function formatPromptSuffix(format?: string, tags?: string[]): string {
    switch (format) {
        case "bulleted_list":
            return ' The "summary" field in your JSON response must be a markdown bulleted list only — no prose. Format: each item on its own line, prefixed with "* " (asterisk + single space), e.g.\n* First item\n* Second item\n* Third item';
        case "number":
            return ' The "summary" field in your JSON response must be a single number only. No units or explanation.';
        case "percentage":
            return ' The "summary" field in your JSON response must be a single percentage value only (e.g. 42%). No explanation.';
        case "monetary_amount":
            return ' The "summary" field in your JSON response must be the monetary value only, including currency symbol (e.g. $1,234.56). No explanation.';
        case "currency":
            return ' The "summary" field in your JSON response must contain only the currency code(s). Wrap each code in double square brackets, e.g. [[USD]] or [[EUR]]. No other text.';
        case "yes_no":
            return ' The "summary" field in your JSON response must be [[Yes]] or [[No]] only. The "reasoning" field MUST include an inline citation [[page:N||quote:verbatim excerpt ≤25 words]] pointing to the exact language in the document that supports the Yes/No answer.';
        case "date":
            return ' The "summary" field in your JSON response must be the date only in DD Month YYYY format (e.g. 1 January 2024). If a range, give both dates separated by an em dash. The "reasoning" field MUST include an inline citation [[page:N||quote:verbatim excerpt ≤25 words]] pointing to the exact place in the document where the date is found.';
        case "tag":
            return tags?.length
                ? ` The \"summary\" field in your JSON response must contain exactly one tag wrapped in double square brackets. Available tags: ${tags.map((t) => `[[${t}]]`).join(", ")}. No other text. The \"reasoning\" field MUST include an inline citation [[page:N||quote:verbatim excerpt ≤25 words]] pointing to the exact language in the document that supports the chosen tag.`
                : "";
        default:
            return "";
    }
}

export const tabularRouter = Router();

type DocumentGrouping = "document" | "folder";
type ReviewRow = {
    id: string;
    review_id: string;
    label: string;
    row_type: "document" | "folder";
    folder_id: string | null;
    document_id: string | null;
    sort_index: number;
    source_document_ids?: string[];
};
type SourceDocument = {
    id: string;
    filename: string;
    file_type: string | null;
    folder_id?: string | null;
    current_version_id?: string | null;
    created_at?: string | null;
    ocr_text?: string | null;
    ocr_status?: string | null;
};
type SupabaseDb = ReturnType<typeof createServerSupabase>;

function distinctStrings(values: unknown[]): string[] {
    return [
        ...new Set(
            values.filter(
                (value): value is string =>
                    typeof value === "string" && value.length > 0,
            ),
        ),
    ];
}

function cellKey(rowId: string, columnIndex: number): string {
    return `${rowId}:${columnIndex}`;
}

function rowSourceKey(row: ReviewRow): string {
    return [...(row.source_document_ids ?? [])].sort().join("|");
}

function normalizeGrouping(value: unknown): DocumentGrouping {
    return value === "folder" ? "folder" : "document";
}

async function fetchSourceDocuments(
    db: SupabaseDb,
    documentIds: string[],
): Promise<SourceDocument[]> {
    if (documentIds.length === 0) return [];
    const { data, error } = await db
        .from("documents")
        .select("id, folder_id, current_version_id, created_at, ocr_text, ocr_status")
        .in("id", documentIds);
    if (error) throw new Error(error.message);
    const documents = (data ?? []) as SourceDocument[];
    await attachActiveVersionPaths(db, documents);
    const position = new Map(documentIds.map((id, index) => [id, index]));
    return documents.sort(
        (a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
    );
}

async function getFolderPathMap(
    db: SupabaseDb,
    projectId: string | null | undefined,
): Promise<Map<string, string>> {
    if (!projectId) return new Map();
    const { data } = await db
        .from("project_subfolders")
        .select("id, name, parent_folder_id")
        .eq("project_id", projectId);
    const folders = (data ?? []) as {
        id: string;
        name: string;
        parent_folder_id: string | null;
    }[];
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const paths = new Map<string, string>();
    const resolve = (id: string): string => {
        const existing = paths.get(id);
        if (existing) return existing;
        const folder = byId.get(id);
        if (!folder) return "Unknown folder";
        const path = folder.parent_folder_id
            ? `${resolve(folder.parent_folder_id)} / ${folder.name}`
            : folder.name;
        paths.set(id, path);
        return path;
    };
    for (const folder of folders) resolve(folder.id);
    return paths;
}

async function createRowsForReview(
    db: SupabaseDb,
    reviewId: string,
    projectId: string | null | undefined,
    documentIds: string[],
    columns: Column[],
    grouping: DocumentGrouping,
): Promise<ReviewRow[]> {
    const docs = await fetchSourceDocuments(db, documentIds);
    const folderPaths = await getFolderPathMap(db, projectId);
    const inputs: {
        label: string;
        row_type: "document" | "folder";
        folder_id: string | null;
        document_id: string | null;
        sourceIds: string[];
    }[] = [];

    if (grouping === "folder" && projectId) {
        const byFolder = new Map<string, SourceDocument[]>();
        for (const doc of docs) {
            if (!doc.folder_id) {
                inputs.push({
                    label: doc.filename,
                    row_type: "document",
                    folder_id: null,
                    document_id: doc.id,
                    sourceIds: [doc.id],
                });
                continue;
            }
            byFolder.set(doc.folder_id, [...(byFolder.get(doc.folder_id) ?? []), doc]);
        }
        for (const [folderId, folderDocs] of byFolder) {
            inputs.push({
                label: folderPaths.get(folderId) ?? "Unknown folder",
                row_type: "folder",
                folder_id: folderId,
                document_id: null,
                sourceIds: folderDocs.map((doc) => doc.id),
            });
        }
    } else {
        for (const doc of docs) {
            inputs.push({
                label: doc.filename,
                row_type: "document",
                folder_id: null,
                document_id: doc.id,
                sourceIds: [doc.id],
            });
        }
    }

    inputs.sort((a, b) => a.label.localeCompare(b.label));
    const { data, error } = await db
        .from("tabular_review_rows")
        .insert(
            inputs.map((input, sort_index) => ({
                review_id: reviewId,
                label: input.label,
                row_type: input.row_type,
                folder_id: input.folder_id,
                document_id: input.document_id,
                sort_index,
            })),
        )
        .select("*");
    if (error) throw new Error(error.message);
    const rows = ((data ?? []) as ReviewRow[]).sort(
        (a, b) => a.sort_index - b.sort_index,
    );
    const sources = rows.flatMap((row) =>
        (inputs[row.sort_index]?.sourceIds ?? []).map((document_id, sort_index) => ({
            row_id: row.id,
            document_id,
            sort_index,
        })),
    );
    if (sources.length) {
        const { error: sourceError } = await db
            .from("tabular_review_row_sources")
            .insert(sources);
        if (sourceError) throw new Error(sourceError.message);
    }
    const cells = rows.flatMap((row) =>
        columns.map((column) => ({
            review_id: reviewId,
            row_id: row.id,
            document_id: row.document_id,
            column_index: column.index,
            status: "pending",
        })),
    );
    if (cells.length) {
        const { error: cellError } = await db.from("tabular_cells").insert(cells);
        if (cellError) throw new Error(cellError.message);
    }
    return rows;
}

async function loadReviewRows(
    db: SupabaseDb,
    reviewId: string,
): Promise<ReviewRow[]> {
    const { data } = await db
        .from("tabular_review_rows")
        .select("*")
        .eq("review_id", reviewId)
        .order("sort_index", { ascending: true });
    const rows = (data ?? []) as ReviewRow[];
    if (!rows.length) return rows;
    const { data: sources } = await db
        .from("tabular_review_row_sources")
        .select("row_id, document_id")
        .in("row_id", rows.map((row) => row.id))
        .order("sort_index", { ascending: true });
    const byRow = new Map<string, string[]>();
    for (const source of sources ?? []) {
        byRow.set(source.row_id, [
            ...(byRow.get(source.row_id) ?? []),
            source.document_id,
        ]);
    }
    return rows.map((row) => ({
        ...row,
        source_document_ids:
            byRow.get(row.id) ?? (row.document_id ? [row.document_id] : []),
    }));
}

/**
 * Folder grouping was introduced after some reviews had already been created.
 * Rebuild the derived rows/cells once for those legacy reviews so generation
 * has actual row inputs rather than completing an empty stream.
 */
async function ensureFolderReviewRows(
    db: SupabaseDb,
    reviewId: string,
    review: Record<string, unknown>,
): Promise<ReviewRow[]> {
    const rows = await loadReviewRows(db, reviewId);
    if (rows.length || normalizeGrouping(review.document_grouping) !== "folder") {
        return rows;
    }

    const documentIds = Array.isArray(review.document_ids)
        ? distinctStrings(review.document_ids)
        : [];
    const columns = Array.isArray(review.columns_config)
        ? (review.columns_config as Column[])
        : [];
    if (!documentIds.length || !columns.length) return rows;

    await createRowsForReview(
        db,
        reviewId,
        typeof review.project_id === "string" ? review.project_id : null,
        documentIds,
        columns,
        "folder",
    );
    return loadReviewRows(db, reviewId);
}

async function loadGroupedRowContent(
    documents: SourceDocument[],
    db: SupabaseDb,
): Promise<{ text: string; rawPdfBase64?: string }> {
    const parts: string[] = [];
    let singleRawPdf: string | undefined;
    for (const document of documents) {
        if (document.ocr_status === "done" && document.ocr_text?.trim()) {
            parts.push(
                `<source document_id="${document.id}" filename="${document.filename}">\n${document.ocr_text.slice(0, 80_000)}\n</source>`,
            );
            continue;
        }
        const active = await loadActiveVersion(document.id, db);
        if (!active) continue;
        const bytes = await downloadFile(active.storage_path);
        if (!bytes) continue;
        let text = "";
        try {
            text = await extractDocumentMarkdown(bytes, active.file_type);
        } catch (error) {
            console.error(`[tabular/grouped] extraction error doc=${document.id}`, error);
        }
        if (text.trim()) {
            parts.push(
                `<source document_id="${document.id}" filename="${active.filename}">\n${text.slice(0, 80_000)}\n</source>`,
            );
        } else if (
            documents.length === 1 &&
            active.file_type?.toLowerCase() === "pdf"
        ) {
            singleRawPdf = Buffer.from(bytes).toString("base64");
        }
    }
    return { text: parts.join("\n\n"), rawPdfBase64: singleRawPdf };
}

async function generateFolderGroupedReview(params: {
    reviewId: string;
    review: Record<string, unknown>;
    userId: string;
    db: SupabaseDb;
    res: Response;
    columns: Column[];
}) {
    const { reviewId, review, userId, db, res, columns } = params;
    const rows = await ensureFolderReviewRows(db, reviewId, review);
    const sourceIds = [
        ...new Set(rows.flatMap((row) => row.source_document_ids ?? [])),
    ];
    const sourceDocuments = await fetchSourceDocuments(db, sourceIds);
    const documentsById = new Map(sourceDocuments.map((doc) => [doc.id, doc]));
    const { tabular_model, tabular_max_pages, api_keys } =
        await getUserModelSettings(userId, db);
    const missingKey = missingModelApiKey(tabular_model, api_keys);
    if (missingKey) {
        res.status(422).json({ code: "missing_api_key", ...missingKey });
        return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const write = (line: string) => res.write(line);

    try {
        for (const row of rows) {
            const rowDocuments = (row.source_document_ids ?? [])
                .map((id) => documentsById.get(id))
                .filter((doc): doc is SourceDocument => !!doc);
            const estimatedPages = rowDocuments.length * 50;
            const cells = await db
                .from("tabular_cells")
                .select("*")
                .eq("review_id", reviewId)
                .eq("row_id", row.id);
            const byColumn = new Map(
                (cells.data ?? []).map((cell) => [cell.column_index, cell]),
            );
            const pendingColumns = columns.filter((column) => {
                const cell = byColumn.get(column.index);
                return !(cell?.status === "done" && cell?.content);
            });
            if (!pendingColumns.length) continue;

            for (const column of pendingColumns) {
                const cell = byColumn.get(column.index);
                if (cell) {
                    await db
                        .from("tabular_cells")
                        .update({ status: "generating", content: null })
                        .eq("id", cell.id);
                } else {
                    await db.from("tabular_cells").insert({
                        review_id: reviewId,
                        row_id: row.id,
                        document_id: row.document_id,
                        column_index: column.index,
                        status: "generating",
                    });
                }
                write(
                    `data: ${JSON.stringify({ type: "cell_update", row_id: row.id, document_id: row.document_id, column_index: column.index, content: null, status: "generating" })}\n\n`,
                );
            }

            if (!rowDocuments.length || estimatedPages > tabular_max_pages) {
                const result: CellResult = !rowDocuments.length
                    ? {
                          summary: "No source documents found for this row.",
                          flag: "red",
                          reasoning: "The review row has no accessible documents.",
                      }
                    : {
                          summary: `Not processed: this row exceeds the configured ${tabular_max_pages}-page limit.`,
                          flag: "red",
                          reasoning: "The page count is conservatively estimated while grouped documents are prepared.",
                      };
                for (const column of pendingColumns) {
                    await db
                        .from("tabular_cells")
                        .update({ content: JSON.stringify(result), status: "error" })
                        .eq("review_id", reviewId)
                        .eq("row_id", row.id)
                        .eq("column_index", column.index);
                    write(
                        `data: ${JSON.stringify({ type: "cell_update", row_id: row.id, document_id: row.document_id, column_index: column.index, content: result, status: "error" })}\n\n`,
                    );
                }
                continue;
            }

            const content = await loadGroupedRowContent(rowDocuments, db);
            const received = new Set<number>();
            await queryTabularAllColumns(
                tabular_model,
                row.label,
                content.text,
                pendingColumns,
                async (columnIndex, result) => {
                    received.add(columnIndex);
                    await db
                        .from("tabular_cells")
                        .update({ content: JSON.stringify(result), status: "done" })
                        .eq("review_id", reviewId)
                        .eq("row_id", row.id)
                        .eq("column_index", columnIndex);
                    write(
                        `data: ${JSON.stringify({ type: "cell_update", row_id: row.id, document_id: row.document_id, column_index: columnIndex, content: result, status: "done" })}\n\n`,
                    );
                },
                api_keys,
                content.rawPdfBase64,
            );
            for (const column of pendingColumns) {
                if (received.has(column.index)) continue;
                const result: CellResult = {
                    summary: "Generation failed. Check server logs for details.",
                    flag: "red",
                    reasoning: "No valid result was received for this column.",
                };
                await db
                    .from("tabular_cells")
                    .update({ content: JSON.stringify(result), status: "error" })
                    .eq("review_id", reviewId)
                    .eq("row_id", row.id)
                    .eq("column_index", column.index);
                write(
                    `data: ${JSON.stringify({ type: "cell_update", row_id: row.id, document_id: row.document_id, column_index: column.index, content: result, status: "error" })}\n\n`,
                );
            }
        }
        write("data: [DONE]\n\n");
    } finally {
        res.end();
    }
}

function providerLabel(provider: Provider): string {
    if (provider === "claude") return "Anthropic";
    if (provider === "openai") return "OpenAI";
    return "Gemini";
}

function missingModelApiKey(model: string, apiKeys: UserApiKeys) {
    const provider = providerForModel(model);
    if (apiKeys[provider]?.trim()) return null;
    return {
        provider,
        model,
        detail: `${providerLabel(provider)} API key is required to use ${model}. Add an API key or select a different tabular review model.`,
    };
}

// GET /tabular-review
tabularRouter.get("/", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();

    const projectIdFilter =
        typeof req.query.project_id === "string" && req.query.project_id
            ? (req.query.project_id as string)
            : null;

    const { data, error } = await db.rpc("get_tabular_reviews_overview", {
        p_user_id: userId,
        p_user_email: userEmail ?? null,
        p_project_id: projectIdFilter,
    });
    if (error) return void res.status(500).json({ detail: error.message });

    res.json(data ?? []);
});

// POST /tabular-review
tabularRouter.post("/", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const {
        title,
        document_ids,
        columns_config,
        workflow_id,
        project_id,
        document_grouping,
    } =
        req.body as {
            title?: string;
            document_ids: string[];
            columns_config: { index: number; name: string; prompt: string }[];
            workflow_id?: string;
            project_id?: string;
            document_grouping?: DocumentGrouping;
        };

    const db = createServerSupabase();
    if (project_id) {
        const access = await checkProjectAccess(
            project_id,
            userId,
            userEmail,
            db,
        );
        if (!access.ok)
            return void res.status(404).json({ detail: "Project not found" });
    }
    const allowedDocumentIds = Array.isArray(document_ids)
        ? await filterAccessibleDocumentIds(
              document_ids,
              userId,
              userEmail,
              db,
          )
        : [];
    const grouping = normalizeGrouping(document_grouping);
    const { data: review, error } = await db
        .from("tabular_reviews")
        .insert({
            user_id: userId,
            title: title ?? null,
            columns_config,
            document_ids: allowedDocumentIds,
            project_id: project_id ?? null,
            workflow_id: workflow_id ?? null,
            document_grouping: grouping,
        })
        .select("*")
        .single();
    if (error || !review)
        return void res
            .status(500)
            .json({ detail: error?.message ?? "Failed to create review" });

    try {
        await createRowsForReview(
            db,
            review.id,
            project_id ?? null,
            allowedDocumentIds,
            columns_config,
            grouping,
        );
    } catch (error) {
        await db.from("tabular_reviews").delete().eq("id", review.id);
        return void res.status(500).json({
            detail: error instanceof Error ? error.message : "Failed to create review rows",
        });
    }

    res.status(201).json(review);
});

// POST /tabular-review/prompt (must come before /:reviewId routes)
tabularRouter.post("/prompt", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const title =
        typeof req.body.title === "string" ? req.body.title.trim() : "";
    if (!title)
        return void res.status(400).json({ detail: "title is required" });

    const format: string =
        typeof req.body.format === "string" ? req.body.format : "text";
    const documentName: string =
        typeof req.body.documentName === "string"
            ? req.body.documentName.trim()
            : "";
    const tags: string[] = Array.isArray(req.body.tags)
        ? req.body.tags.filter((t: unknown) => typeof t === "string")
        : [];

    const formatDescriptions: Record<string, string> = {
        text: "free-form text",
        bulleted_list: "a bulleted list",
        number: "a single number",
        percentage: "a percentage value",
        monetary_amount: "a monetary amount",
        currency: "a currency code",
        yes_no: "Yes or No",
        date: "a date",
        tag: tags.length ? `one of these tags: ${tags.join(", ")}` : "a tag",
    };
    const formatHint = formatDescriptions[format] ?? "free-form text";
    const tagsNote =
        format === "tag" && tags.length
            ? `\nAvailable tags: ${tags.join(", ")}`
            : "";
    const docNote = documentName ? `\nDocument type/name: ${documentName}` : "";

    const userMessage =
        `Column title: ${title}` +
        docNote +
        `\nExpected response format: ${formatHint}` +
        tagsNote +
        `\n\nWrite the best extraction prompt for a legal tabular review column with this title. ` +
        `Do NOT include any instruction about the response format in the prompt — ` +
        `format handling is applied separately and must not be duplicated inside the prompt text.`;

    try {
        const { title_model, api_keys } = await getUserModelSettings(userId);
        const raw = await completeText({
            model: title_model,
            systemPrompt:
                'You write high-quality column prompts for legal tabular review workflows. Return only valid JSON with a single field: {"prompt": string}. The prompt you write must focus solely on what to extract — never on how to format the response.',
            user: userMessage,
            maxTokens: 512,
            apiKeys: api_keys,
        });
        const parsed = JSON.parse(
            raw
                .replace(/^```(?:json)?\n?/i, "")
                .replace(/\n?```$/, "")
                .trim(),
        ) as { prompt?: unknown };
        if (typeof parsed.prompt === "string" && parsed.prompt.trim()) {
            res.json({ prompt: parsed.prompt.trim(), source: "llm" });
        } else {
            res.status(502).json({ detail: "LLM returned an empty prompt" });
        }
    } catch {
        res.status(502).json({ detail: "Failed to generate prompt from LLM" });
    }
});

// GET /tabular-review/:reviewId
tabularRouter.get("/:reviewId", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const db = createServerSupabase();

    const { data: review, error } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (error || !review)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });

    const rows = await ensureFolderReviewRows(db, reviewId, review);
    const { data: cells } = await db
        .from("tabular_cells")
        .select("*")
        .eq("review_id", reviewId);
    const cellDocIds = [...new Set((cells ?? []).map((c) => c.document_id))];
    const rowDocIds = rows.flatMap(
        (row) => row.source_document_ids ?? [],
    );
    const hasExplicitDocIds = Array.isArray(review.document_ids);
    const explicitDocIds = hasExplicitDocIds
        ? (review.document_ids as string[])
        : [];
    const docIds = hasExplicitDocIds
        ? explicitDocIds
        : rowDocIds.length
          ? rowDocIds
          : cellDocIds;
    const docsResult =
        docIds.length > 0
            ? await db.from("documents").select("*").in("id", docIds)
            : { data: [] as Record<string, unknown>[] };
    const docs = (docsResult.data ?? []) as unknown as {
        id: string;
        current_version_id?: string | null;
    }[];
    await attachActiveVersionPaths(db, docs);

    res.json({
        review: { ...review, is_owner: access.isOwner },
        cells: (cells ?? []).map((cell) => ({
            ...cell,
            content: parseCellContent(cell.content),
        })),
        rows,
        documents: docs,
    });
});

// GET /tabular-review/:reviewId/people
// Owner email + display_name plus member display_names — the analog of
// /projects/:id/people. Used by the standalone TR detail page's People
// modal so the roster can show display_names alongside emails.
tabularRouter.get("/:reviewId/people", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const db = createServerSupabase();

    const { data: review } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, shared_with")
        .eq("id", reviewId)
        .single();
    if (!review)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });

    const sharedWith: string[] = (
        Array.isArray(review.shared_with)
            ? (review.shared_with as string[])
            : []
    ).map((e) => (e ?? "").toLowerCase());

    // Use the mirrored profile email so sharing checks do not scan auth.users.
    const { userByEmail, userById } = await loadProfileUsersByEmail(db);

    const ownerInfo = userById.get(review.user_id as string);
    res.json({
        owner: {
            user_id: review.user_id,
            email: ownerInfo?.email ?? null,
            display_name: ownerInfo?.display_name ?? null,
        },
        members: sharedWith.map((email) => {
            const u = userByEmail.get(email);
            const display_name = u?.display_name ?? null;
            return { email, display_name };
        }),
    });
});

// PATCH /tabular-review/:reviewId
tabularRouter.patch("/:reviewId", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const updates: Record<string, unknown> = {};
    if (req.body.title != null) updates.title = req.body.title;
    const documentGroupingUpdateProvided =
        req.body.document_grouping !== undefined;
    const projectIdUpdateProvided = req.body.project_id !== undefined;
    const projectIdUpdate =
        req.body.project_id === null
            ? null
            : typeof req.body.project_id === "string" &&
                req.body.project_id.trim()
              ? req.body.project_id.trim()
              : undefined;
    if (projectIdUpdateProvided && projectIdUpdate === undefined) {
        return void res.status(400).json({
            detail: "project_id must be a non-empty string or null",
        });
    }
    // shared_with edits are owner-only — gated below after we know who's
    // making the call. Normalize lowercase + dedupe + drop empties.
    let sharedWithUpdate: string[] | undefined;
    if (Array.isArray(req.body.shared_with)) {
        const normalizedUserEmail = userEmail?.trim().toLowerCase();
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const raw of req.body.shared_with) {
            if (typeof raw !== "string") continue;
            const e = raw.trim().toLowerCase();
            if (!e || seen.has(e)) continue;
            if (normalizedUserEmail && e === normalizedUserEmail) {
                return void res.status(400).json({
                    detail: "You cannot share a tabular review with yourself.",
                });
            }
            seen.add(e);
            cleaned.push(e);
        }
        sharedWithUpdate = cleaned;
    }
    updates.updated_at = new Date().toISOString();

    const db = createServerSupabase();
    const { data: existingReview, error: reviewError } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (reviewError || !existingReview)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(
        existingReview,
        userId,
        userEmail,
        db,
    );
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });
    if (req.body.columns_config != null) {
        if (!access.isOwner) {
            return void res.status(403).json({
                detail: "Only the review owner can change columns",
            });
        }
        updates.columns_config = req.body.columns_config;
    }
    if (Array.isArray(req.body.document_ids) && !access.isOwner) {
        return void res.status(403).json({
            detail: "Only the review owner can change documents",
        });
    }
    if (documentGroupingUpdateProvided) {
        if (!access.isOwner) {
            return void res.status(403).json({
                detail: "Only the review owner can change grouping",
            });
        }
        updates.document_grouping = normalizeGrouping(req.body.document_grouping);
    }
    if (sharedWithUpdate !== undefined) {
        if (!access.isOwner)
            return void res
                .status(403)
                .json({ detail: "Only the review owner can change sharing" });
        const missingSharedUsers = await findMissingUserEmails(
            db,
            sharedWithUpdate,
        );
        if (missingSharedUsers.length > 0) {
            return void res.status(400).json({
                detail: `${missingSharedUsers[0]} does not belong to a Mike user.`,
            });
        }
        updates.shared_with = sharedWithUpdate;
    }
    if (projectIdUpdateProvided) {
        if (!access.isOwner) {
            return void res.status(403).json({
                detail: "Only the review owner can move a review",
            });
        }
        if (projectIdUpdate) {
            const projectAccess = await checkProjectAccess(
                projectIdUpdate,
                userId,
                userEmail,
                db,
            );
            if (!projectAccess.ok) {
                return void res
                    .status(404)
                    .json({ detail: "Target project not found" });
            }
        }
        updates.project_id = projectIdUpdate;
    }

    let persistedDocumentIds: string[] | undefined;
    if (Array.isArray(req.body.document_ids)) {
        persistedDocumentIds = await filterAccessibleDocumentIds(
            req.body.document_ids,
            userId,
            userEmail,
            db,
        );
        updates.document_ids = persistedDocumentIds;
    }

    const { data: updatedReview, error: updateError } = await db
        .from("tabular_reviews")
        .update(updates)
        .eq("id", reviewId)
        .select("*")
        .single();
    if (updateError || !updatedReview)
        return void res.status(500).json({
            detail: updateError?.message ?? "Failed to update review",
        });

    const shouldRebuildRows =
        Array.isArray(req.body.document_ids) ||
        documentGroupingUpdateProvided ||
        projectIdUpdateProvided;
    if (shouldRebuildRows) {
        const oldRows = await loadReviewRows(db, reviewId);
        const oldRowsById = new Map(oldRows.map((row) => [row.id, row]));
        const { data: oldCells } = await db
            .from("tabular_cells")
            .select("row_id, column_index, content, status")
            .eq("review_id", reviewId);
        const oldCellBySourceKey = new Map<
            string,
            { content: unknown; status: string }
        >();
        for (const cell of oldCells ?? []) {
            if (!cell.row_id) continue;
            const row = oldRowsById.get(cell.row_id);
            if (!row) continue;
            oldCellBySourceKey.set(`${rowSourceKey(row)}:${cell.column_index}`, {
                content: cell.content,
                status: cell.status,
            });
        }

        const { error: deleteRowsError } = await db
            .from("tabular_review_rows")
            .delete()
            .eq("review_id", reviewId);
        if (deleteRowsError)
            return void res.status(500).json({ detail: deleteRowsError.message });

        const documentIds =
            persistedDocumentIds ??
            (Array.isArray(updatedReview.document_ids)
                ? (updatedReview.document_ids as string[])
                : []);
        try {
            await createRowsForReview(
                db,
                reviewId,
                updatedReview.project_id,
                documentIds,
                (updatedReview.columns_config ?? []) as Column[],
                normalizeGrouping(updatedReview.document_grouping),
            );
            const newRows = await loadReviewRows(db, reviewId);
            for (const row of newRows) {
                for (const column of (updatedReview.columns_config ?? []) as Column[]) {
                    const previous = oldCellBySourceKey.get(
                        `${rowSourceKey(row)}:${column.index}`,
                    );
                    if (!previous?.content) continue;
                    await db
                        .from("tabular_cells")
                        .update({
                            content: previous.content,
                            status: previous.status,
                        })
                        .eq("review_id", reviewId)
                        .eq("row_id", row.id)
                        .eq("column_index", column.index);
                }
            }
        } catch (error) {
            return void res.status(500).json({
                detail:
                    error instanceof Error
                        ? error.message
                        : "Failed to rebuild review rows",
            });
        }
    } else if (Array.isArray(req.body.columns_config)) {
        const rows = await loadReviewRows(db, reviewId);
        const { data: existingCells } = await db
            .from("tabular_cells")
            .select("row_id, document_id, column_index")
            .eq("review_id", reviewId);
        const existingKeys = new Set(
            (existingCells ?? []).map((cell) =>
                cell.row_id
                    ? cellKey(cell.row_id, cell.column_index)
                    : `${cell.document_id}:${cell.column_index}`,
            ),
        );
        const newCells = rows.flatMap((row) =>
            ((updatedReview.columns_config ?? []) as Column[])
                .filter(
                    (column) => !existingKeys.has(cellKey(row.id, column.index)),
                )
                .map((column) => ({
                    review_id: reviewId,
                    row_id: row.id,
                    document_id: row.document_id,
                    column_index: column.index,
                    status: "pending",
                })),
        );
        if (newCells.length) {
            const { error: insertError } = await db
                .from("tabular_cells")
                .insert(newCells);
            if (insertError)
                return void res.status(500).json({ detail: insertError.message });
        }
    }

    res.json({
        ...updatedReview,
        ...(persistedDocumentIds ? { document_ids: persistedDocumentIds } : {}),
    });
});

// DELETE /tabular-review/:reviewId
tabularRouter.delete("/:reviewId", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const { reviewId } = req.params;
    const db = createServerSupabase();
    const { error } = await db
        .from("tabular_reviews")
        .delete()
        .eq("id", reviewId)
        .eq("user_id", userId);
    if (error) return void res.status(500).json({ detail: error.message });
    res.status(204).send();
});

// POST /tabular-review/:reviewId/clear-cells
// Reset cells to an empty/pending state for the given row_ids or document_ids.
tabularRouter.post("/:reviewId/clear-cells", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const { document_ids, row_ids } = req.body as {
        document_ids?: string[];
        row_ids?: string[];
    };

    if (
        (!Array.isArray(row_ids) || row_ids.length === 0) &&
        (!Array.isArray(document_ids) || document_ids.length === 0)
    )
        return void res
            .status(400)
            .json({ detail: "row_ids or document_ids is required" });

    const db = createServerSupabase();
    const { data: review, error: reviewError } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id")
        .eq("id", reviewId)
        .single();
    if (reviewError || !review)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });

    let query = db
        .from("tabular_cells")
        .update({ content: null, status: "pending" })
        .eq("review_id", reviewId);
    query = Array.isArray(row_ids) && row_ids.length
        ? query.in("row_id", row_ids)
        : query.in("document_id", document_ids ?? []);
    const { error } = await query;
    if (error) return void res.status(500).json({ detail: error.message });
    res.status(204).send();
});

// POST /tabular-review/:reviewId/regenerate-cell
tabularRouter.post(
    "/:reviewId/regenerate-cell",
    requireAuth,
    async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const { reviewId } = req.params;
        const { document_id, row_id, column_index } = req.body as {
            document_id?: string;
            row_id?: string;
            column_index: number;
        };

        if ((!document_id && !row_id) || column_index == null)
            return void res
                .status(400)
                .json({
                    detail: "row_id or document_id and column_index are required",
                });

        const db = createServerSupabase();
        const { data: review, error: reviewError } = await db
            .from("tabular_reviews")
            .select("*")
            .eq("id", reviewId)
            .single();
        if (reviewError || !review)
            return void res.status(404).json({ detail: "Review not found" });
        const access = await ensureReviewAccess(review, userId, userEmail, db);
        if (!access.ok)
            return void res.status(404).json({ detail: "Review not found" });

        const column = (
            review.columns_config as {
                index: number;
                name: string;
                prompt: string;
                format?: string;
                tags?: string[];
            }[]
        ).find((c) => c.index === column_index);
        if (!column)
            return void res.status(400).json({ detail: "Column not found" });

        const rows = await loadReviewRows(db, reviewId);
        const row = row_id
            ? rows.find((candidate) => candidate.id === row_id)
            : rows.find((candidate) => candidate.document_id === document_id);
        if (!row)
            return void res.status(404).json({ detail: "Review row not found" });
        const sourceIds = row.source_document_ids ?? [];
        const allowedSourceIds = await filterAccessibleDocumentIds(
            sourceIds,
            userId,
            userEmail,
            db,
        );
        if (allowedSourceIds.length !== sourceIds.length)
            return void res.status(404).json({ detail: "Document not found" });
        const sourceDocuments = await fetchSourceDocuments(db, sourceIds);
        if (!sourceDocuments.length)
            return void res.status(404).json({ detail: "Document not found" });

        const { tabular_model, tabular_max_pages, api_keys } = await getUserModelSettings(
            userId,
            db,
        );
        const missingKey = missingModelApiKey(tabular_model, api_keys);
        if (missingKey) {
            return void res.status(422).json({
                code: "missing_api_key",
                ...missingKey,
            });
        }

        await db
            .from("tabular_cells")
            .update({ status: "generating", content: null })
            .eq("review_id", reviewId)
            .eq("row_id", row.id)
            .eq("column_index", column_index);

        if (sourceDocuments.length * 50 > tabular_max_pages) {
            const result: CellResult = {
                summary: `Not processed: this row exceeds the configured ${tabular_max_pages}-page limit.`,
                flag: "red",
                reasoning: "The grouped row was skipped before extraction to keep tabular review requests within the configured page limit.",
            };
            await db
                .from("tabular_cells")
                .update({ content: JSON.stringify(result), status: "error" })
                .eq("review_id", reviewId)
                .eq("row_id", row.id)
                .eq("column_index", column_index);
            return void res.status(400).json({ detail: result.summary });
        }

        const content = await loadGroupedRowContent(sourceDocuments, db);
        let result: CellResult | null = null;
        await queryTabularAllColumns(
            tabular_model,
            row.label,
            content.text,
            [column],
            async (_columnIndex, generatedResult) => {
                result = generatedResult;
            },
            api_keys,
            content.rawPdfBase64,
        );

        if (!result) {
            await db
                .from("tabular_cells")
                .update({ status: "error" })
                .eq("review_id", reviewId)
                .eq("row_id", row.id)
                .eq("column_index", column_index);
            return void res.status(500).json({ detail: "Generation failed" });
        }

        await db
            .from("tabular_cells")
            .update({ content: JSON.stringify(result), status: "done" })
            .eq("review_id", reviewId)
            .eq("row_id", row.id)
            .eq("column_index", column_index);

        res.json(result);
    },
);

// POST /tabular-review/:reviewId/generate
tabularRouter.post("/:reviewId/generate", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const db = createServerSupabase();

    const { data: review, error: reviewError } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (reviewError || !review)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });

    const columns: {
        index: number;
        name: string;
        prompt: string;
        format?: string;
        tags?: string[];
    }[] = review.columns_config ?? [];
    if (columns.length === 0)
        return void res.status(400).json({ detail: "No columns configured" });

    if (review.document_grouping === "folder") {
        await generateFolderGroupedReview({
            reviewId,
            review,
            userId,
            db,
            res,
            columns,
        });
        return;
    }

    const { data: cells } = await db
        .from("tabular_cells")
        .select("*")
        .eq("review_id", reviewId);
    const cellMap = new Map<string, Record<string, unknown>>();
    for (const cell of cells ?? [])
        cellMap.set(`${cell.document_id}:${cell.column_index}`, cell);

    const configuredDocIds = Array.isArray(review.document_ids)
        ? distinctStrings(review.document_ids)
        : [];
    const docIds = configuredDocIds.length
        ? configuredDocIds
        : distinctStrings((cells ?? []).map((cell) => cell.document_id));
    const allowedDocIds = new Set(
        await filterAccessibleDocumentIds(docIds, userId, userEmail, db),
    );
    let docs: Record<string, unknown>[] = [];
    if (docIds.length > 0) {
        const filteredIds = docIds.filter((id) => allowedDocIds.has(id));
        const { data } =
            filteredIds.length > 0
                ? await db
                      .from("documents")
                      .select("id, current_version_id, ocr_text, ocr_status")
                      .in("id", filteredIds)
                : { data: [] as Record<string, unknown>[] };
        docs = data ?? [];
    } else if (review.project_id) {
        const { data } = await db
            .from("documents")
            .select("id, current_version_id, ocr_text, ocr_status")
            .eq("project_id", review.project_id)
            .order("created_at", { ascending: true });
        docs = data ?? [];
    }
    if (docs.length === 0) {
        return void res.status(400).json({
            detail: "No accessible documents are configured for this review",
        });
    }
    await attachActiveVersionPaths(
        db,
        docs as {
            id: string;
            current_version_id?: string | null;
        }[],
    );

    const { tabular_model, api_keys } = await getUserModelSettings(userId, db);
    const missingKey = missingModelApiKey(tabular_model, api_keys);
    if (missingKey) {
        return void res.status(422).json({
            code: "missing_api_key",
            ...missingKey,
        });
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const write = (line: string) => res.write(line);

    try {
        await Promise.all(
            docs.map(async (doc) => {
                const docId = doc.id as string;
                let markdown = "";
                let rawPdfBase64: string | undefined;

                const filename =
                    (typeof doc.filename === "string" && doc.filename.trim()
                        ? doc.filename.trim()
                        : "Untitled document");
                const storagePath =
                    typeof doc.storage_path === "string" ? doc.storage_path : "";
                const fileType =
                    typeof doc.file_type === "string" ? doc.file_type : "";
                if (doc.ocr_status === "done" && typeof doc.ocr_text === "string" && doc.ocr_text.trim()) {
                    markdown = doc.ocr_text;
                } else if (storagePath) {
                    const buf = await downloadFile(storagePath);
                    if (buf) {
                        try {
                            markdown = await extractDocumentMarkdown(
                                buf,
                                fileType,
                            );
                        } catch (err) {
                            console.error(
                                `[tabular/generate] extraction error doc=${docId}`,
                                err,
                            );
                        }
                        if (!markdown.trim() && fileType === "pdf") {
                            rawPdfBase64 = Buffer.from(buf).toString("base64");
                        }
                    }
                }

                // Filter to only columns that need processing
                const columnsToProcess = columns.filter((col) => {
                    const cell = cellMap.get(`${docId}:${col.index}`);
                    return !(cell?.status === "done" && cell?.content);
                });
                if (columnsToProcess.length === 0) return;

                // Mark all as generating upfront
                for (const col of columnsToProcess) {
                    write(
                        `data: ${JSON.stringify({ type: "cell_update", document_id: docId, column_index: col.index, content: null, status: "generating" })}\n\n`,
                    );
                    const existingCell = cellMap.get(`${docId}:${col.index}`);
                    if (existingCell) {
                        await db
                            .from("tabular_cells")
                            .update({ status: "generating", content: null })
                            .eq("id", existingCell.id);
                    } else {
                        await db.from("tabular_cells").insert({
                            review_id: reviewId,
                            document_id: docId,
                            column_index: col.index,
                            status: "generating",
                        });
                    }
                }

                // Single LLM call for all columns, streaming one JSON line per column
                const receivedColumns = new Set<number>();
                try {
                    await queryTabularAllColumns(
                        tabular_model,
                        filename,
                        markdown,
                        columnsToProcess,
                        async (columnIndex, result) => {
                            receivedColumns.add(columnIndex);
                            await db
                                .from("tabular_cells")
                                .update({
                                    content: JSON.stringify(result),
                                    status: "done",
                                })
                                .eq("review_id", reviewId)
                                .eq("document_id", docId)
                                .eq("column_index", columnIndex);
                            write(
                                `data: ${JSON.stringify({ type: "cell_update", document_id: docId, column_index: columnIndex, content: result, status: "done" })}\n\n`,
                            );
                        },
                        api_keys,
                        rawPdfBase64,
                    );
                } catch (err) {
                    console.error(
                        `[tabular/generate] queryTabularAllColumns error doc=${docId}`,
                        safeErrorLog(err),
                    );
                }

                // Mark any columns the LLM didn't return as error
                for (const col of columnsToProcess) {
                    if (!receivedColumns.has(col.index)) {
                        await db
                            .from("tabular_cells")
                            .update({ status: "error" })
                            .eq("review_id", reviewId)
                            .eq("document_id", docId)
                            .eq("column_index", col.index);
                        write(
                            `data: ${JSON.stringify({ type: "cell_update", document_id: docId, column_index: col.index, content: null, status: "error" })}\n\n`,
                        );
                    }
                }
            }),
        );

        write("data: [DONE]\n\n");
    } catch (err) {
        console.error("[tabular/generate] stream error", safeErrorLog(err));
        try {
            write(
                `data: ${JSON.stringify({ type: "error", message: safeErrorMessage(err, "Stream error") })}\n\ndata: [DONE]\n\n`,
            );
        } catch {
            /* ignore */
        }
    } finally {
        res.end();
    }
});

// GET /tabular-review/:reviewId/chats — list chats (metadata only, no messages)
tabularRouter.get("/:reviewId/chats", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const db = createServerSupabase();

    // Verify access (owner or shared-project member).
    const { data: review, error } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id")
        .eq("id", reviewId)
        .single();
    if (error || !review)
        return void res.status(404).json({ detail: "Review not found" });
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok)
        return void res.status(404).json({ detail: "Review not found" });

    // Show every member's chats for the review (collaborative), not just
    // the requester's. Per-chat access is gated above by review access.
    const { data: chats } = await db
        .from("tabular_review_chats")
        .select("id, title, created_at, updated_at, user_id")
        .eq("review_id", reviewId)
        .order("updated_at", { ascending: false });

    res.json(chats ?? []);
});

// DELETE /tabular-review/:reviewId/chats/:chatId — delete a single chat
tabularRouter.delete(
    "/:reviewId/chats/:chatId",
    requireAuth,
    async (req, res) => {
        const userId = res.locals.userId as string;
        const { chatId } = req.params;
        const db = createServerSupabase();
        // Owner-only delete — sibling collaborators shouldn't be able to wipe
        // each other's threads.
        const { error } = await db
            .from("tabular_review_chats")
            .delete()
            .eq("id", chatId)
            .eq("user_id", userId);
        if (error) return void res.status(500).json({ detail: error.message });
        res.status(204).send();
    },
);

// PATCH /tabular-review/:reviewId/chats/:chatId — rename a chat
tabularRouter.patch(
    "/:reviewId/chats/:chatId",
    requireAuth,
    async (req, res) => {
        const userId = res.locals.userId as string;
        const { chatId } = req.params;
        const title =
            typeof req.body?.title === "string" ? req.body.title.trim() : "";
        if (!title)
            return void res.status(400).json({ detail: "Title is required" });
        const db = createServerSupabase();
        // Owner-only rename — mirrors the delete rule above.
        const { error } = await db
            .from("tabular_review_chats")
            .update({ title: title.slice(0, 200) })
            .eq("id", chatId)
            .eq("user_id", userId);
        if (error) return void res.status(500).json({ detail: error.message });
        res.status(204).send();
    },
);

// GET /tabular-review/:reviewId/chats/:chatId/messages — messages for a single chat
tabularRouter.get(
    "/:reviewId/chats/:chatId/messages",
    requireAuth,
    async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const { reviewId, chatId } = req.params;
        const db = createServerSupabase();

        const { data: review } = await db
            .from("tabular_reviews")
            .select("id, user_id, project_id")
            .eq("id", reviewId)
            .single();
        if (!review)
            return void res.status(404).json({ detail: "Review not found" });
        const access = await ensureReviewAccess(review, userId, userEmail, db);
        if (!access.ok)
            return void res.status(404).json({ detail: "Review not found" });

        const { data: chat, error: chatError } = await db
            .from("tabular_review_chats")
            .select("id, review_id")
            .eq("id", chatId)
            .single();
        if (chatError || !chat || chat.review_id !== reviewId)
            return void res.status(404).json({ detail: "Chat not found" });

        const { data: messages } = await db
            .from("tabular_review_chat_messages")
            .select("id, role, content, annotations, created_at")
            .eq("chat_id", chatId)
            .order("created_at", { ascending: true });

        res.json(messages ?? []);
    },
);

// ---------------------------------------------------------------------------
// Tabular citation parsing
// ---------------------------------------------------------------------------

type TabularParsedCitation = {
    ref: number;
    col_index: number;
    row_index: number;
    quote: string;
};

const TABULAR_CITATIONS_BLOCK_RE = /<CITATIONS>\s*([\s\S]*?)\s*<\/CITATIONS>/;

function parseTabularCitations(text: string): TabularParsedCitation[] {
    const match = text.match(TABULAR_CITATIONS_BLOCK_RE);
    if (!match) return [];
    try {
        return JSON.parse(match[1]) as TabularParsedCitation[];
    } catch {
        return [];
    }
}

function extractTabularAnnotations(
    fullText: string,
    tabularStore: TabularCellStore,
) {
    return parseTabularCitations(fullText).map((c) => ({
        type: "tabular_citation" as const,
        ref: c.ref,
        col_index: c.col_index,
        row_index: c.row_index,
        col_name:
            tabularStore.columns[c.col_index]?.name ?? `Col ${c.col_index}`,
        doc_name:
            tabularStore.documents[c.row_index]?.filename ??
            `Row ${c.row_index}`,
        quote: c.quote,
    }));
}

// ---------------------------------------------------------------------------
// Build messages for tabular chat
// ---------------------------------------------------------------------------

function buildTabularMessages(
    messages: ChatMessage[],
    tabularStore: TabularCellStore,
    reviewTitle: string,
): unknown[] {
    const docList = tabularStore.documents
        .map((d, i) => `- ROW:${i} "${d.filename}"`)
        .join("\n");
    const colList = tabularStore.columns
        .map((c, i) => `- COL:${i} "${c.name}"`)
        .join("\n");

    const systemContent = `You are Mike, an AI legal assistant. You are helping with the tabular review titled "${reviewTitle}".

The review extracts specific fields from multiple legal documents into a structured table.
You do NOT have the cell content yet — call read_table_cells to fetch the cells you need before answering.

DOCUMENTS (rows):
${docList || "- (none)"}

COLUMNS (fields):
${colList || "- (none)"}

TABULAR CITATION INSTRUCTIONS:
When you reference specific cell content, place a numbered marker [1], [2], etc. inline in your prose at the point of reference.

After your complete response, append a <CITATIONS> block containing a JSON array with one entry per marker:

<CITATIONS>
[
  {"ref": 1, "col_index": 0, "row_index": 2, "quote": "verbatim text from the cell"},
  {"ref": 2, "col_index": 1, "row_index": 0, "quote": "another excerpt"}
]
</CITATIONS>

Rules:
- col_index and row_index are 0-based (matching the COL/ROW numbers listed above)
- Only cite cells you have read via read_table_cells
- quote should be verbatim text from the cell's summary
- Omit <CITATIONS> if you make no citations
- Do not fabricate cell content
- Answer in clear, concise prose. You may use markdown formatting.`;

    const formatted: unknown[] = [{ role: "system", content: systemContent }];
    for (const msg of messages) {
        formatted.push({ role: msg.role, content: msg.content ?? "" });
    }
    return formatted;
}

// ---------------------------------------------------------------------------
// POST /tabular-review/:reviewId/chat — agentic streaming
// ---------------------------------------------------------------------------

// POST /tabular-review/:reviewId/chat
tabularRouter.post("/:reviewId/chat", requireAuth, async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const {
        messages,
        chat_id: existingChatId,
        review_title: clientReviewTitle,
        project_name: clientProjectName,
    } = req.body as {
        messages: ChatMessage[];
        chat_id?: string;
        review_title?: string;
        project_name?: string;
    };

    const lastUser = [...(messages ?? [])]
        .reverse()
        .find((m) => m.role === "user");
    if (!lastUser?.content?.trim()) {
        return void res
            .status(400)
            .json({ detail: "messages must include a user message" });
    }

    const db = createServerSupabase();
    const { data: review, error } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (error || !review)
        return void res.status(404).json({ detail: "Review not found" });
    const reviewAccess = await ensureReviewAccess(
        review,
        userId,
        userEmail,
        db,
    );
    if (!reviewAccess.ok)
        return void res.status(404).json({ detail: "Review not found" });

    // Present folder review rows as the chat table's rows. The actual source
    // documents are only needed to resolve their labels and active filenames.
    const { data: cells } = await db
        .from("tabular_cells")
        .select("*")
        .eq("review_id", reviewId);
    const reviewRows = await loadReviewRows(db, reviewId);
    const sourceDocIds = distinctStrings(
        reviewRows.flatMap((row) => row.source_document_ids ?? []),
    );
    const docIds = sourceDocIds.length
        ? sourceDocIds
        : distinctStrings((cells ?? []).map((cell: any) => cell.document_id));
    let sourceDocs: {
        id: string;
        filename: string;
        current_version_id?: string | null;
    }[] = [];
    if (docIds.length > 0) {
        const { data } = await db
            .from("documents")
            .select("id, current_version_id")
            .in("id", docIds)
            .order("created_at", { ascending: true });
        const attachedDocs = (data ?? []) as {
            id: string;
            current_version_id?: string | null;
            filename?: string | null;
        }[];
        await attachActiveVersionPaths(db, attachedDocs);
        sourceDocs = attachedDocs.map((doc) => ({
            ...doc,
            filename:
                (typeof doc.filename === "string" && doc.filename.trim()) ||
                "Untitled document",
        }));
    }
    const sourceDocsById = new Map(sourceDocs.map((doc) => [doc.id, doc]));
    const docs = reviewRows.length
        ? reviewRows.map((row) => ({
              id: row.id,
              filename:
                  row.label ||
                  sourceDocsById.get(row.document_id ?? "")?.filename ||
                  "Untitled document",
          }))
        : sourceDocs;

    const sortedColumns = (
        (review.columns_config ?? []) as { index: number; name: string }[]
    ).sort((a, b) => a.index - b.index);

    const tabularStore: TabularCellStore = {
        columns: sortedColumns,
        documents: docs,
        cells: new Map(
            (cells ?? []).map((c: any) => [
                `${c.column_index}:${c.row_id ?? c.document_id}`,
                parseCellContent(c.content),
            ]),
        ),
    };

    const { tabular_model, api_keys } = await getUserModelSettings(userId, db);
    const missingKey = missingModelApiKey(tabular_model, api_keys);
    if (missingKey) {
        return void res.status(422).json({
            code: "missing_api_key",
            ...missingKey,
        });
    }

    // Create or verify chat record
    let chatId = existingChatId ?? null;
    let chatTitle: string | null = null;
    const isFirstExchange =
        messages.filter((m) => m.role === "user").length === 1;

    if (chatId) {
        // The chat must belong to this exact review and to the requester.
        // Review access alone is not enough: otherwise a user could reuse one
        // of their chats from a different review in this route.
        const { data: existing } = await db
            .from("tabular_review_chats")
            .select("id, title, review_id, user_id")
            .eq("id", chatId)
            .single();
        const canUse =
            !!existing &&
            existing.review_id === reviewId &&
            existing.user_id === userId;
        if (!canUse || !existing) chatId = null;
        else chatTitle = existing.title;
    }

    if (!chatId) {
        const { data: newChat } = await db
            .from("tabular_review_chats")
            .insert({ review_id: reviewId, user_id: userId })
            .select("id, title")
            .single();
        chatId = newChat?.id ?? null;
        chatTitle = newChat?.title ?? null;
    }

    // Persist user message
    if (chatId) {
        await db.from("tabular_review_chat_messages").insert({
            chat_id: chatId,
            role: "user",
            content: lastUser.content,
        });
    }

    const apiMessages = buildTabularMessages(
        messages,
        tabularStore,
        review.title || "Untitled Review",
    );

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const write = (line: string) => res.write(line);
    const streamAbort = new AbortController();
    let streamFinished = false;
    res.on("close", () => {
        if (!streamFinished) streamAbort.abort();
    });

    if (chatId) {
        write(`data: ${JSON.stringify({ type: "chat_id", chatId })}\n\n`);
    }

    try {
        const { fullText, events } = await runLLMStream({
            apiMessages,
            docStore: new Map(),
            docIndex: {},
            userId,
            db,
            write,
            extraTools: TABULAR_TOOLS,
            includeResearchTools: false,
            tabularStore,
            buildCitations: (text) =>
                extractTabularAnnotations(text, tabularStore),
            model: tabular_model,
            apiKeys: api_keys,
            signal: streamAbort.signal,
        });

        const persistedEvents = stripTransientAssistantEvents(events);
        const annotations = extractTabularAnnotations(fullText, tabularStore);

        if (chatId) {
            await db.from("tabular_review_chat_messages").insert({
                chat_id: chatId,
                role: "assistant",
                content: persistedEvents.length ? persistedEvents : null,
                annotations: annotations.length ? annotations : null,
            });
            await db
                .from("tabular_review_chats")
                .update({ updated_at: new Date().toISOString() })
                .eq("id", chatId);
        }

        // Generate title on first exchange
        if (chatId && isFirstExchange && !chatTitle && lastUser.content) {
            const { title_model } = await getUserModelSettings(userId, db);
            const title = await generateChatTitle(
                title_model,
                lastUser.content,
                {
                    reviewTitle: clientReviewTitle ?? review.title ?? null,
                    projectName: clientProjectName ?? null,
                },
                api_keys,
            );
            if (title) {
                await db
                    .from("tabular_review_chats")
                    .update({ title })
                    .eq("id", chatId);
                write(
                    `data: ${JSON.stringify({ type: "chat_title", chatId, title })}\n\n`,
                );
            }
        }
    } catch (err) {
        if (isAbortError(err)) {
            console.log("[tabular/chat] client aborted stream", { chatId });
            if (chatId && err instanceof AssistantStreamError) {
                const partial = buildCancelledAssistantMessage({
                    fullText: err.fullText,
                    events: err.events,
                    buildCitations: (fullText) =>
                        extractTabularAnnotations(fullText, tabularStore),
                });
                const annotations = partial.citations;
                const { error: saveError } = await db
                    .from("tabular_review_chat_messages")
                    .insert({
                        chat_id: chatId,
                        role: "assistant",
                        content: partial.events.length ? partial.events : null,
                        annotations: annotations.length
                            ? annotations
                            : null,
                    });
                if (saveError) {
                    console.error(
                        "[tabular/chat] failed to save aborted stream",
                        saveError,
                    );
                }
                await db
                    .from("tabular_review_chats")
                    .update({ updated_at: new Date().toISOString() })
                    .eq("id", chatId);
            }
            return;
        }
        console.error("[tabular/chat] error", safeErrorLog(err));
        const message = safeErrorMessage(err, "Stream error");
        const errorEvents = err instanceof AssistantStreamError
            ? stripTransientAssistantEvents(err.events)
            : [{ type: "error" as const, message }];
        const errorFullText =
            err instanceof AssistantStreamError ? err.fullText : "";
        if (chatId) {
            try {
                const annotations = extractTabularAnnotations(
                    errorFullText,
                    tabularStore,
                );
                const { error: saveError } = await db
                    .from("tabular_review_chat_messages")
                    .insert({
                        chat_id: chatId,
                        role: "assistant",
                        content: errorEvents.length ? errorEvents : null,
                        annotations: annotations.length ? annotations : null,
                    });
                if (saveError)
                    console.error("[tabular/chat] failed to save error", saveError);
            } catch (saveErr) {
                console.error("[tabular/chat] failed to save error", saveErr);
            }
        }
        try {
            write(
                `data: ${JSON.stringify({ type: "error", message })}\n\n`,
            );
            write("data: [DONE]\n\n");
        } catch {
            /* ignore */
        }
    } finally {
        streamFinished = true;
        res.end();
    }
});

function parseCellContent(
    raw: unknown,
): { summary: string; flag?: string; reasoning?: string } | null {
    if (!raw) return null;
    if (typeof raw === "object" && raw !== null && "summary" in raw) {
        const c = raw as {
            summary?: unknown;
            flag?: unknown;
            reasoning?: unknown;
        };
        return {
            summary: String(c.summary ?? ""),
            flag: (["green", "grey", "yellow", "red"] as const).includes(
                c.flag as "green",
            )
                ? (c.flag as string)
                : undefined,
            reasoning: typeof c.reasoning === "string" ? c.reasoning : "",
        };
    }
    if (typeof raw === "string") {
        try {
            const p = JSON.parse(raw) as {
                summary?: unknown;
                value?: unknown;
                flag?: unknown;
                reasoning?: unknown;
            };
            return {
                summary: String(p.summary ?? p.value ?? "").trim(),
                flag: (["green", "grey", "yellow", "red"] as const).includes(
                    p.flag as "green",
                )
                    ? (p.flag as string)
                    : undefined,
                reasoning: typeof p.reasoning === "string" ? p.reasoning : "",
            };
        } catch {
            return { summary: raw, flag: "grey", reasoning: "" };
        }
    }
    return null;
}

async function queryTabularCell(
    model: string,
    filename: string,
    documentText: string,
    columnPrompt: string,
    format?: string,
    tags?: string[],
    apiKeys?: import("../lib/llm").UserApiKeys,
) {
    const suffix = formatPromptSuffix(format as never, tags);
    const fullPrompt = `${columnPrompt}${suffix} If not found, state "Not Found". Leave all reasoning and explanation in the "reasoning" field only.`;

    const EXTRACTION_SYSTEM = `You are a legal document analyst. Return ONLY valid JSON:
{"summary": string, "flag": "green"|"grey"|"yellow"|"red", "reasoning": string}

The "summary" and "reasoning" field values may use markdown formatting (bullets, bold, italics, etc.) — the values are still plain JSON strings (escape newlines as \\n), but the text inside will be rendered as markdown in the UI.

The "summary" field must contain only the extracted value with inline citations — no explanation or reasoning. Every factual claim in "summary" must be followed immediately by a citation in the format [[page:N||quote:exact quoted text]], where N is the page number and the quote is a short verbatim excerpt (≤ 25 words). The quote must be narrowly scoped to the specific claim it supports — extract only the exact words that support that statement, not the surrounding sentence or paragraph. Do not have multiple claims share the same long quote; if two different statements need different evidence, give each its own short, narrowly-scoped quote. All reasoning and explanation belongs in "reasoning" only, which may also contain citations.`;

    let raw: string;
    try {
        raw = await completeText({
            model,
            systemPrompt: EXTRACTION_SYSTEM,
            user: `Document: ${filename}\n\n${documentText.slice(0, 120_000)}\n\n---\nInstruction: ${fullPrompt}`,
            maxTokens: 2048,
            apiKeys,
        });
    } catch (err) {
        console.error("[queryTabularCell] completion failed", safeErrorLog(err));
        return null;
    }
    try {
        const parsed = JSON.parse(
            raw
                .replace(/^```(?:json)?\n?/i, "")
                .replace(/\n?```$/, "")
                .trim(),
        ) as {
            summary?: unknown;
            value?: unknown;
            flag?: unknown;
            reasoning?: unknown;
        };
        return {
            summary:
                String(parsed.summary ?? parsed.value ?? "").trim() ||
                "Not addressed",
            flag: (["green", "grey", "yellow", "red"] as const).includes(
                parsed.flag as "green",
            )
                ? (parsed.flag as "green")
                : "grey",
            reasoning: String(parsed.reasoning ?? ""),
        };
    } catch {
        return raw.trim()
            ? {
                  summary: raw.trim().slice(0, 500),
                  flag: "grey" as const,
                  reasoning: "",
              }
            : null;
    }
}

async function generateChatTitle(
    model: string,
    firstUserMessage: string,
    context?: { reviewTitle?: string | null; projectName?: string | null },
    apiKeys?: import("../lib/llm").UserApiKeys,
): Promise<string | null> {
    try {
        const contextLines: string[] = [];
        if (context?.projectName)
            contextLines.push(`Project: ${context.projectName}`);
        if (context?.reviewTitle)
            contextLines.push(`Tabular review: ${context.reviewTitle}`);
        const contextBlock = contextLines.length
            ? `This chat is in the context of a tabular review.\n${contextLines.join("\n")}\n\n`
            : "";

        const raw = await completeText({
            model,
            user: `${contextBlock}Generate a short title (4-6 words) for a chat that starts with the message below. The title should reflect the user's specific question, not the review or project name. Return only the title, no punctuation, no quotes:\n\n${firstUserMessage}`,
            maxTokens: 64,
            apiKeys,
        });
        return raw.trim().slice(0, 80) || null;
    } catch {
        return null;
    }
}

function buildTabularContext(
    columns: any[],
    docs: any[],
    cells: any[],
): string {
    const lines: string[] = [
        "# Tabular Review Context\n",
        "Columns (0-based index):",
    ];
    columns.forEach((col: any, i: number) =>
        lines.push(`- COL:${i} → "${col.name}"`),
    );
    lines.push("", "Documents (0-based row index):");
    docs.forEach((doc: any, i: number) =>
        lines.push(`- ROW:${i} → "${doc.filename}"`),
    );
    lines.push("", "## Table Data\n");
    lines.push(`| Document | ${columns.map((c: any) => c.name).join(" | ")} |`);
    lines.push(`|---|${columns.map(() => "---").join("|")}|`);
    docs.forEach((doc: any, rowIdx: number) => {
        const rowCells = columns.map((col: any, colPos: number) => {
            const cell = cells.find(
                (c: any) =>
                    c.document_id === doc.id && c.column_index === col.index,
            ) as any;
            if (
                !cell ||
                cell.status === "pending" ||
                cell.status === "generating"
            ) {
                return `(pending) [[COL:${colPos}||ROW:${rowIdx}]]`;
            }
            if (cell.status === "error") {
                return `(error) [[COL:${colPos}||ROW:${rowIdx}]]`;
            }
            const content = parseCellContent(cell.content);
            const summary = content?.summary?.trim() || "(not yet generated)";
            const truncated =
                summary.length > 400 ? summary.slice(0, 400) + "…" : summary;
            return `${truncated} [[COL:${colPos}||ROW:${rowIdx}]]`;
        });
        lines.push(
            `| ROW:${rowIdx} ${doc.filename} | ${rowCells.join(" | ")} |`,
        );
    });
    return lines.join("\n");
}

type CellResult = {
    summary: string;
    flag: "green" | "grey" | "yellow" | "red";
    reasoning: string;
};
type Column = {
    index: number;
    name: string;
    prompt: string;
    format?: string;
    tags?: string[];
};

async function queryTabularAllColumns(
    model: string,
    filename: string,
    documentText: string,
    columns: Column[],
    onResult: (columnIndex: number, result: CellResult) => Promise<void>,
    apiKeys?: import("../lib/llm").UserApiKeys,
    rawPdfBase64?: string,
): Promise<void> {
    const columnsDesc = columns
        .map((col) => {
            const suffix = formatPromptSuffix(col.format as never, col.tags);
            const fullPrompt = `${col.prompt}${suffix} If not found, state "Not Found".`;
            return `Column ${col.index} — "${col.name}": ${fullPrompt}`;
        })
        .join("\n");

    const SYSTEM = `You are a legal document analyst. Extract information for each column listed below.

For each column, output exactly one minified JSON object on its own line (no line breaks inside the JSON), then a newline. Process columns in order and output each result as soon as you finish it.

Line format:
{"column_index": <N>, "summary": <string>, "flag": <"green"|"grey"|"yellow"|"red">, "reasoning": <string>}

Rules:
- "summary": the extracted value with inline citations [[page:N||quote:verbatim excerpt ≤25 words]] after every factual claim. No explanation or reasoning here. Quotes must be narrowly scoped to the specific claim — extract only the exact supporting words, not the full surrounding sentence. Do not reuse one long quote across multiple statements; give each claim its own short, precise quote.
- "flag": green = standard/favorable, yellow = needs attention, red = problematic/unfavorable, grey = neutral/not found
- "reasoning": brief explanation of the extraction
- The "summary" and "reasoning" string VALUES may use markdown (bullets, bold, italics, etc.) — escape newlines as \\n inside the JSON string. This markdown is rendered in the UI.
- Output ONLY the JSON lines themselves. Do NOT wrap the response in markdown code fences (e.g. \`\`\`json), and do not add any preamble or summary.`;

    let contentBuffer = "";
    const pending: Promise<unknown>[] = [];

    const processLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed) as {
                column_index?: unknown;
                summary?: unknown;
                flag?: unknown;
                reasoning?: unknown;
            };
            if (typeof parsed.column_index !== "number") return;
            const col = columns.find((c) => c.index === parsed.column_index);
            if (!col) return;
            await onResult(parsed.column_index, {
                summary: String(parsed.summary ?? "").trim() || "Not addressed",
                flag: (["green", "grey", "yellow", "red"] as const).includes(
                    parsed.flag as "green",
                )
                    ? (parsed.flag as CellResult["flag"])
                    : "grey",
                reasoning: String(parsed.reasoning ?? ""),
            });
        } catch {
            // malformed line — skip
        }
    };

    const onContentDelta = (delta: string) => {
        contentBuffer += delta;
        let newlineIdx: number;
        while ((newlineIdx = contentBuffer.indexOf("\n")) !== -1) {
            const completedLine = contentBuffer.slice(0, newlineIdx);
            contentBuffer = contentBuffer.slice(newlineIdx + 1);
            pending.push(processLine(completedLine));
        }
    };

    try {
        const provider = providerForModel(model);
        if (rawPdfBase64 && provider === "openai") {
            for (const column of columns) {
                await onResult(column.index, {
                    summary: "Not processed: scanned PDFs require a Gemini or Claude model. Update your model preference in Account Settings.",
                    flag: "grey",
                    reasoning: "OpenAI does not support native PDF vision.",
                });
            }
        } else if (rawPdfBase64 && (provider === "gemini" || provider === "claude")) {
            const userParts: GeminiUserPart[] = [
                {
                    text: `Document: ${filename}\n\nColumns to extract:\n${columnsDesc}`,
                },
                {
                    inlineData: {
                        mimeType: "application/pdf",
                        data: rawPdfBase64,
                    },
                },
            ];
            if (provider === "gemini") {
                await streamGeminiMultimodal({
                    model,
                    systemPrompt: SYSTEM,
                    userParts,
                    apiKeys: { gemini: apiKeys?.gemini },
                    callbacks: { onContentDelta },
                });
            } else {
                await streamClaudeMultimodal({
                    model,
                    systemPrompt: SYSTEM,
                    userParts,
                    apiKeys: { claude: apiKeys?.claude },
                    callbacks: { onContentDelta },
                });
            }
        } else {
            const user = `Document: ${filename}\n\n${documentText.slice(0, 120_000)}\n\n---\nColumns to extract:\n${columnsDesc}`;
            await streamChatWithTools({
                model,
                systemPrompt: SYSTEM,
                messages: [{ role: "user", content: user }],
                tools: [],
                apiKeys,
                callbacks: { onContentDelta },
            });
        }
    } catch (err) {
        console.error("[queryTabularAllColumns] stream failed", safeErrorLog(err));
    }

    if (contentBuffer.trim()) pending.push(processLine(contentBuffer));
    await Promise.all(pending);
}

async function extractDocumentMarkdown(
    buf: ArrayBuffer,
    fileType: string | null | undefined,
): Promise<string> {
    const normalizedType = (fileType ?? "").toLowerCase();
    if (normalizedType === "pdf") return extractPdfMarkdown(buf);
    if (normalizedType === "docx") return extractDocxMarkdown(buf);
    if (isSpreadsheetDocumentType(normalizedType)) {
        // SheetJS handles .xlsx/.xlsm/.xls directly, no PDF detour.
        return spreadsheetToLLMText(Buffer.from(buf));
    }
    if (normalizedType === "pptx") {
        return extractPresentationText(Buffer.from(buf));
    }
    if (
        isPresentationDocumentType(normalizedType) ||
        isWordDocumentType(normalizedType)
    ) {
        const pdfBuf = await docxToPdf(Buffer.from(buf));
        const pdfArrayBuffer = pdfBuf.buffer.slice(
            pdfBuf.byteOffset,
            pdfBuf.byteOffset + pdfBuf.byteLength,
        ) as ArrayBuffer;
        return extractPdfMarkdown(pdfArrayBuffer);
    }
    return extractDocxMarkdown(buf);
}

async function extractPdfMarkdown(buf: ArrayBuffer): Promise<string> {
    try {
        const pdfjsLib = await import(
            "pdfjs-dist/legacy/build/pdf.mjs" as string
        );
        const pdf = await (
            pdfjsLib as unknown as {
                getDocument: (opts: unknown) => {
                    promise: Promise<{
                        numPages: number;
                        getPage: (n: number) => Promise<{
                            getTextContent: () => Promise<{
                                items: { str?: string; hasEOL?: boolean }[];
                            }>;
                        }>;
                    }>;
                };
            }
        ).getDocument({ data: new Uint8Array(buf) }).promise;
        const pages: string[] = [];
        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const tc = await page.getTextContent();
            const text = tc.items
                .filter((it): it is { str: string } => "str" in it)
                .map((it) => it.str)
                .join(" ")
                .trim();
            if (text) pages.push(`## Page ${i}\n\n${text}`);
        }
        return pages.join("\n\n");
    } catch {
        return "";
    }
}

async function extractDocxMarkdown(buf: ArrayBuffer): Promise<string> {
    try {
        const mammoth = await import("mammoth");
        const normalized = await normalizeDocxZipPaths(Buffer.from(buf));
        const { value: html } = await mammoth.convertToHtml({
            buffer: normalized,
        });
        return html
            .replace(
                /<h([1-6])[^>]*>(.*?)<\/h\1>/gi,
                (_, l, t) => "#".repeat(Number(l)) + " " + t + "\n\n",
            )
            .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
            .replace(/<li[^>]*>(.*?)<\/li>/gi, "- $1\n")
            .replace(/<p[^>]*>(.*?)<\/p>/gi, "$1\n\n")
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    } catch {
        return "";
    }
}
