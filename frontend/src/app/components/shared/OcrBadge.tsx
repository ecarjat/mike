"use client";

import { TriangleAlert } from "lucide-react";
import type { MikeDocument } from "./types";

export function OcrBadge({
    status,
    pagesDone,
    pageCount,
}: {
    status: MikeDocument["ocr_status"];
    pagesDone?: number | null;
    pageCount?: number | null;
}) {
    if (!status || status === "done") return null;

    if (status === "pending" || status === "processing") {
        const total = pageCount && pageCount > 0 ? pageCount : null;
        const pct = total ? Math.round(((pagesDone ?? 0) / total) * 100) : null;
        return (
            <span className="flex items-center gap-1 text-[10px] text-gray-400 shrink-0 whitespace-nowrap">
                {pct !== null ? (
                    <>
                        <div className="w-10 h-1 bg-gray-200 rounded-full overflow-hidden">
                            <div
                                className="h-full bg-gray-400 rounded-full transition-all duration-500"
                                style={{ width: `${pct}%` }}
                            />
                        </div>
                        <span>{pct}%</span>
                    </>
                ) : (
                    <span>Scanning…</span>
                )}
            </span>
        );
    }

    if (status === "failed") {
        return (
            <span
                className="flex items-center gap-0.5 text-[10px] text-amber-500 shrink-0 whitespace-nowrap"
                title="OCR failed — document may not be searchable by all models"
            >
                <TriangleAlert className="h-2.5 w-2.5" />
                OCR failed
            </span>
        );
    }

    return null;
}
