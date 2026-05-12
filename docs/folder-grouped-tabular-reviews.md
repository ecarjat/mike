# Folder-Grouped Tabular Reviews

## Goal

Allow a project tabular review to treat all documents in the same project subfolder as one logical review row.

This is for contract packages where several files together form one legal instrument, for example:

- main agreement
- amendment
- side letter
- schedule
- data processing addendum

The review should answer each column from the combined legal position across the folder's documents, while citations still point to the exact source document and page.

## Current Behavior

Tabular review is currently document-oriented.

- A selected document creates one row.
- Each row is processed independently.
- The LLM receives one filename and one document text.
- Citations point back to that single document.

This is not sufficient when one contract is split across related documents, because the model may answer from the main agreement without considering amendments or side letters.

## Desired Behavior

For project tabular reviews, add an option:

```text
Group documents by subfolder
```

When enabled:

- Each selected subfolder becomes one tabular row.
- All selected ready documents directly inside that subfolder are source documents for that row.
- Documents in different subfolders are reviewed separately.
- Root-level documents should remain individual rows by default.
- Empty folders are ignored.

Example:

```text
Project
  /Customer A Contract/
    MSA.pdf
    Amendment 1.pdf
    DPA.pdf
  /Customer B Contract/
    MSA.pdf
    Order Form.pdf
  Root memo.pdf
```

Rows:

```text
Customer A Contract
Customer B Contract
Root memo.pdf
```

## Confirmed Design Decisions

Use these decisions for implementation:

- Introduce `tabular_review_rows`.
- Folder grouping applies only to project-scoped tabular reviews.
- Group only direct documents in the same subfolder. Do not recurse into nested folders in v1.
- Root-level documents remain individual document rows.
- Row membership is snapshotted at review creation/update time. Moving documents between folders later does not silently change an existing review.
- Grouping uses only the selected documents. It does not automatically pull every document in a selected folder unless those documents were selected.
- Folder row labels use the full folder path where available, not just the leaf name.
- Grouped-row citations must include `doc_id`; unresolved grouped citations must not guess a document.
- Before any LLM extraction is started, the backend must count total pages for each row source set and reject rows over the configured maximum.

## Data Model

Preferred approach: introduce first-class tabular review rows.

```sql
create table public.tabular_review_rows (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.tabular_reviews(id) on delete cascade,
  label text not null,
  row_type text not null check (row_type in ('document', 'folder')),
  folder_id uuid references public.project_subfolders(id) on delete set null,
  document_id uuid references public.documents(id) on delete set null,
  sort_index integer not null default 0,
  created_at timestamptz not null default now()
);
```

Add a source join table so folder rows can snapshot exactly which selected documents belonged to the row:

```sql
create table public.tabular_review_row_sources (
  row_id uuid not null references public.tabular_review_rows(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  sort_index integer not null default 0,
  primary key (row_id, document_id)
);
```

Update cells to reference rows:

```sql
alter table public.tabular_cells
  add column row_id uuid references public.tabular_review_rows(id) on delete cascade;
```

Long term, `tabular_cells.document_id` should become legacy/nullable. During migration, existing cells can be backfilled with one row per current document.

Add a grouping mode to reviews:

```sql
alter table public.tabular_reviews
  add column document_grouping text not null default 'document'
  check (document_grouping in ('document', 'folder'));
```

Recommended indexes:

```sql
create index if not exists tabular_review_rows_review_idx
  on public.tabular_review_rows(review_id, sort_index);

create index if not exists tabular_review_row_sources_document_idx
  on public.tabular_review_row_sources(document_id);

create index if not exists tabular_cells_review_row_idx
  on public.tabular_cells(review_id, row_id, column_index);
```

RLS policies must mirror `tabular_cells`: access is granted through the parent review.

## Row Source Resolution

For `row_type = 'document'`:

- Source set is the single `document_id`.

For `row_type = 'folder'`:

- Source set comes from `tabular_review_row_sources`.
- Row creation groups selected ready documents by direct `folder_id`.
- Source ordering should be deterministic:
  - source `sort_index`,
  - otherwise `documents.created_at asc`,
  - fallback `filename asc`.

Nested folders should not be included in the first version unless explicitly designed. A document belongs to its direct folder only.

Folder row labels should be full paths where possible:

```text
Commercial / Customer A Contract
```

Root-level selected documents produce document rows, not one synthetic root folder row.

## Page Count Gate

Before running any LLM extraction for a row, the backend must count the total pages in the row's source documents.

Configuration:

```env
TABULAR_MAX_GROUP_PAGES=250
```

Default if unset:

```text
250 pages
```

Page counting rules:

- Use `documents.page_count` where available.
- Treat missing page counts conservatively:
  - for PDFs/DOCX with unknown page count, either extract/count pages before LLM generation or count as `TABULAR_UNKNOWN_PAGE_COUNT_FALLBACK`.
  - recommended fallback default: `50`.
- The page gate applies to both document rows and folder rows.
- For document rows, this prevents unexpectedly huge single documents.
- For folder rows, this prevents overlarge contract packages.

If a row exceeds the maximum:

- Do not call the LLM for that row.
- Mark pending cells for the row as `error`.
- Store a clear error payload in each affected cell:

```json
{
  "summary": "Not processed",
  "flag": "red",
  "reasoning": "This document group has 312 pages, exceeding the configured maximum of 250 pages."
}
```

Stream an error update per affected cell so the UI updates immediately.

Open decision for later: whether to allow per-review overrides. For v1, use only the server-side env limit.

## LLM Interface

Current interface is single-document:

```ts
queryGeminiAllColumns(model, filename, documentText, columns, onResult, apiKeys)
```

Replace or wrap it with a multi-source interface:

```ts
type TabularSourceDocument = {
  documentId: string;
  filename: string;
  pageCount: number | null;
  text: string;
};

type TabularDocumentGroup = {
  rowId: string;
  label: string;
  sources: TabularSourceDocument[];
  totalPages: number;
};

queryColumnsForDocumentGroup({
  model,
  group,
  columns,
  onResult,
  apiKeys,
});
```

The prompt must explicitly tell the model it is reviewing a set of related documents:

```text
You are reviewing a group of related documents that together form one contract package.

Use all source documents collectively. If one document amends, overrides,
supplements, or qualifies another, reflect the combined legal position.

Every factual claim must cite the specific source document id, page number,
and quote.
```

Each source should be delimited clearly:

```text
<source document_id="..." filename="MSA.pdf">
...
</source>

<source document_id="..." filename="Amendment 1.pdf">
...
</source>
```

The function must not accept a flat `documentText` string for grouped rows. It should accept a source array and construct the prompt internally so every source has a stable id and filename.

## Citations

Citations must remain document-specific, not folder-specific.

Recommended citation format:

```text
[[doc_id:8f3...||page:12||quote:verbatim excerpt]]
```

The UI can render this as:

```text
MSA.pdf, p.12
```

Click behavior:

- Resolve `doc_id` to the source document.
- Open that document in the side panel.
- Navigate to `page`.
- Highlight `quote` where possible.

This preserves the current traceability model while allowing the row itself to represent a folder/package.

Backward compatibility:

- Continue parsing existing `[[page:N||quote:...]]` citations for document rows.
- For grouped rows, require `doc_id`.
- If a grouped-row citation lacks `doc_id`, render it as unresolved/ambiguous rather than linking to the wrong document.

## Generation Flow

For each review:

1. Load `tabular_review_rows`.
2. For each row, resolve its source documents.
3. Count total pages for the row's source documents.
4. If total pages exceed `TABULAR_MAX_GROUP_PAGES`, mark cells as `error` and skip LLM extraction for that row.
5. Load active versions for each source document.
6. Extract markdown for each source.
7. Build a multi-source group prompt.
8. Generate all pending columns for that row.
9. Store cell output against `row_id` and `column_index`.

Generation should stream cell updates by `row_id` instead of `document_id`.

```json
{
  "type": "cell_update",
  "row_id": "...",
  "column_index": 2,
  "content": { "...": "..." },
  "status": "done"
}
```

During transition, the API may include both `row_id` and `document_id` for legacy document rows.

For grouped rows, the stream payload should include source metadata needed by the UI:

```json
{
  "type": "cell_update",
  "row_id": "...",
  "column_index": 2,
  "content": { "...": "..." },
  "status": "done",
  "sources": [
    { "document_id": "...", "filename": "MSA.pdf" }
  ]
}
```

## UI Changes

Creation modal:

- Show the grouping option only for project-scoped reviews.
- Label:

```text
Group documents by subfolder
```

- Help text:

```text
Documents in the same subfolder will be reviewed together as one contract package.
```

Review table:

- Row label should show folder name for folder rows.
- Provide an expandable source list in the row header or side panel.
- Root document rows continue to show filename.

Add/remove documents:

- Adding a document to an existing grouped review should add or update the relevant folder row.
- Moving documents between folders after review creation should not silently change completed reviews unless the user explicitly refreshes/rebuilds rows.
- Removing a row from a grouped review removes the review row, not the underlying documents.
- Clearing results should operate on selected row IDs.

## Important Product Decisions

### Root-Level Documents

Default: root-level documents remain individual rows.

Reason: root often contains miscellaneous files. Grouping all root documents together could produce misleading legal conclusions.

### Nested Folders

Default: direct folder only.

Reason: recursive grouping can surprise users. It can be added later as:

```text
Include nested subfolders
```

### Existing Reviews

Existing reviews should remain document-oriented.

Migration should create one row per existing document so current reviews keep working.

### Moved Documents

Folder-grouped reviews should snapshot row membership at creation time.

Reason: if a user moves files later, historical review outputs should not change silently.

A later command can support:

```text
Refresh rows from current folder structure
```

### Selected Documents Only

Folder grouping should group only selected ready documents.

Reason: selection is explicit user intent. Automatically adding unselected documents from the same folder can include irrelevant or privileged material unexpectedly.

### Maximum Pages

Use a server-side maximum page count before LLM extraction.

Reason: it gives deterministic cost and context protection before any model call is made.

## Risks

- Token limits: a folder may contain many long documents.
- Citation ambiguity: citations must include `doc_id` for grouped rows.
- Conflicting documents: prompt must instruct the model to resolve amendments and overrides, not just summarize all matches.
- UI complexity: cells, row labels, exports, and chat context must all understand row groups.

## Minimal First Version

1. Add `document_grouping` to `tabular_reviews`.
2. Add `tabular_review_rows`.
3. Add `tabular_review_row_sources`.
4. Add `row_id` to `tabular_cells`.
5. Backfill existing reviews with document rows.
6. Add folder grouping option in the creation modal.
7. Generate grouped rows using the new multi-source LLM interface.
8. Count pages before extraction and reject rows over `TABULAR_MAX_GROUP_PAGES`.
9. Store and stream cells by `row_id`.
10. Add `doc_id` citation parsing/rendering.

## Implementation Plan

### Phase 1: Schema and Migration

Create a new migration instead of editing the already-applied initial migration for deployed databases.

Tasks:

1. Add `tabular_reviews.document_grouping`.
2. Create `tabular_review_rows`.
3. Create `tabular_review_row_sources`.
4. Add nullable `tabular_cells.row_id`.
5. Backfill one `tabular_review_rows` row for every distinct `(review_id, document_id)` currently in `tabular_cells`.
6. Backfill `tabular_review_row_sources` for those rows.
7. Backfill `tabular_cells.row_id`.
8. Add indexes.
9. Add RLS policies for new tables.
10. Keep `tabular_cells.document_id` during transition for backward compatibility.

Fresh schema files should then be updated to include the new model.

### Phase 2: Backend Row Model

Update `backend/src/routes/tabular.ts`.

Tasks:

1. Add row creation helpers:
   - `buildDocumentRows(documentIds)`
   - `buildFolderGroupedRows(documentIds, projectId)`
   - `folderPathLabel(folderId)`
2. Update `POST /tabular-review` to accept:

```ts
document_grouping?: "document" | "folder";
```

3. For document grouping:
   - create one row per document.
   - create one row source per row.
   - create cells by `row_id`.
4. For folder grouping:
   - group selected ready project documents by direct `folder_id`.
   - create folder rows for non-null folder IDs.
   - create document rows for root-level documents.
   - create row sources for each selected source document.
   - create cells by `row_id`.
5. Update `GET /tabular-review/:reviewId` to return:

```ts
{
  review,
  rows,
  cells,
  documents
}
```

where `rows` include their `sources`.

### Phase 3: Generation and Page Gate

Add configuration:

```ts
const TABULAR_MAX_GROUP_PAGES = parseInt(process.env.TABULAR_MAX_GROUP_PAGES ?? "250", 10);
const TABULAR_UNKNOWN_PAGE_COUNT_FALLBACK = parseInt(process.env.TABULAR_UNKNOWN_PAGE_COUNT_FALLBACK ?? "50", 10);
```

Tasks:

1. Replace document-based generation loop with row-based generation loop.
2. Resolve sources for each row from `tabular_review_row_sources`.
3. Count total pages before loading/extracting full text.
4. If total pages exceed the maximum:
   - update every pending cell in the row to `error`;
   - store the standard error content;
   - stream `cell_update` events;
   - skip LLM calls for that row.
5. For rows within the limit:
   - load active versions;
   - extract markdown per source;
   - call `queryColumnsForDocumentGroup`.
6. Update regenerate-cell endpoint to accept `row_id`.
7. Update clear-cells endpoint to accept `row_ids`.

During a compatibility window, the endpoints may also accept `document_id` and map it to the corresponding document row.

### Phase 4: Multi-Source LLM Function

Create a new extraction helper:

```ts
queryColumnsForDocumentGroup({
  model,
  group,
  columns,
  onResult,
  apiKeys,
});
```

Tasks:

1. Preserve current JSON-line streaming output contract.
2. Update system prompt for contract-package reasoning.
3. Require citations in grouped rows to include `doc_id`.
4. Continue allowing legacy page-only citations for document rows.
5. Consider source text budget:
   - page gate handles gross limits;
   - still cap total injected text to a model-safe character limit;
   - if truncation is used, disclose it in cell reasoning or mark error.

### Phase 5: Frontend Types and API Client

Update `frontend/src/app/components/shared/types.ts`:

```ts
export interface TabularReviewRow {
  id: string;
  review_id: string;
  label: string;
  row_type: "document" | "folder";
  folder_id: string | null;
  document_id: string | null;
  sources: MikeDocument[];
  sort_index: number;
}

export interface TabularCell {
  row_id: string;
  document_id?: string | null; // legacy
  ...
}
```

Update `mikeApi.ts`:

- `createTabularReview` accepts `document_grouping`.
- `getTabularReview` returns `rows`.
- `streamTabularGeneration` consumes row-based events.
- `regenerateTabularCell` accepts `rowId`.
- `clearTabularCells` accepts `rowIds`.

### Phase 6: Frontend UI

Update:

- `AddNewTRModal.tsx`
- `TabularReviewView.tsx`
- `TRTable.tsx`
- `TRSidePanel.tsx`
- `TabularCell.tsx`
- `exportToExcel.ts`

Tasks:

1. Add `Group documents by subfolder` checkbox for project-scoped reviews.
2. Replace table row source from `documents` to `rows`.
3. Rename selection state from `selectedDocIds` to `selectedRowIds`.
4. Row label:
   - folder rows: full folder path;
   - document rows: filename.
5. Show source document count for folder rows.
6. Side panel:
   - show all source documents for a folder row;
   - open the cited document when citation includes `doc_id`.
7. Excel export:
   - first column becomes `Document / Group`;
   - optionally add `Source Documents` column for folder rows.

### Phase 7: Citation Parser

Update `citation-utils.ts`.

Support both:

```text
[[page:12||quote:...]]
[[doc_id:uuid||page:12||quote:...]]
```

Return:

```ts
type TabularCitation = {
  documentId?: string;
  page: number;
  quote: string;
};
```

Rules:

- Document rows can resolve page-only citations to the row's single source document.
- Folder rows require `documentId`.
- Folder-row citations without `documentId` render as unresolved and do not open a document.

### Phase 8: Tabular Chat

Update tabular chat context to understand rows.

Tasks:

1. Include row labels and source documents in tabular store.
2. Keep chat citations tied to source documents.
3. Update row/column citation annotations from row index to `row_id` where possible.

### Phase 9: Tests and Validation

Manual validation:

1. Existing document-oriented review still loads and generates.
2. New grouped review creates folder rows and root document rows.
3. Grouped row answers reflect amendments/side letters.
4. Grouped row citations open the correct source document and page.
5. Over-limit group skips LLM extraction and marks cells as error.
6. Regenerate one grouped cell uses all row sources.
7. Clearing selected rows works.
8. Excel export includes grouped rows and source documents.

Automated tests should cover:

- row creation from selected document IDs;
- folder grouping direct-only behavior;
- migration backfill;
- page gate behavior;
- citation parsing for legacy and grouped formats.

## Validation Plan

Create a project with:

```text
/Contract A/
  MSA.pdf
  Amendment.pdf
/Contract B/
  MSA.pdf
  Side Letter.pdf
Standalone.pdf
```

Expected:

- Grouped review creates three rows.
- Contract A answer reflects both MSA and Amendment.
- Contract B answer reflects both MSA and Side Letter.
- Standalone remains a single-document row.
- Citations open the correct source document.
- Existing non-grouped tabular reviews still work.
