import { z } from "zod";

export const canonicalStatuses = ["OK", "PARTIAL", "ISSUE", "UNKNOWN", "NOT_APPLICABLE"] as const;
export const importFields = ["promotion_code", "promotion_id", "store_code", "chain_code", "store_id", "observed_at", "status", "source_record_id", "promotion_revision", "questionnaire_revision", "reason_code", "reason_text", "evidence_url"] as const;
export type ImportField = typeof importFields[number];
export type CanonicalStatus = typeof canonicalStatuses[number];
export function safeImportEvidenceUrl(value: string | null | undefined): string | null {
  if (!value || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}
export const importMappingSchema = z.object({
  version: z.literal(1),
  sourceSystem: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  columns: z.partialRecord(z.enum(importFields), z.string().min(1).max(4000)).refine((columns) => {
    const values = Object.values(columns);
    return new Set(values).size === values.length && columns.observed_at && columns.status
      && (columns.promotion_id || columns.promotion_code) && (columns.store_id || (columns.store_code && columns.chain_code));
  }, "Mapujte čas, status, promoci a prodejnu; jeden sloupec nesmí mít více významů."),
  statuses: z.record(z.string().trim().min(1).max(100), z.enum(canonicalStatuses)).refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 50),
  timeContract: z.literal("ISO_DATE_OR_OFFSET"),
  mode: z.literal("ATOMIC"),
}).strict();
export type ImportMapping = z.infer<typeof importMappingSchema>;
export const commitImportSchema = z.object({
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.uuid(),
  acknowledgement: z.string().trim().min(10).max(2000).optional(),
  mode: z.literal("ATOMIC"),
}).strict();
export type CommitImportInput = z.infer<typeof commitImportSchema>;
export interface ImportRowFeedback {
  row: number;
  original: Partial<Record<ImportField, string>>;
  normalized: NormalizedObservation | null;
  errors: string[];
  warnings: string[];
  duplicate: boolean;
}
export interface NormalizedObservation {
  promotionId: string;
  revisionId: string;
  scopeAcceptedRevisionId: string;
  storeId: string;
  promotionCode: string;
  storeCode: string;
  revisionKnown: boolean;
  sourceRecordId: string | null;
  sourceStatus: string;
  status: CanonicalStatus;
  observedAt: string | null;
  observedDate: string;
  precision: "DATE" | "TIMESTAMP";
  originalTime: string;
  originalTimezone: string | null;
  reasonCode: string | null;
  reasonText: string | null;
  evidenceUrl: string | null;
  contentHash: string;
  dedupKey: string;
}
export interface ImportBatchView {
  id: string;
  workspaceId: string;
  status: "PREVIEW" | "COMMITTED";
  version: number;
  mapping: ImportMapping;
  fileSelection: { format: "CSV" | "XLSX"; delimiter?: string; worksheet?: string };
  receivedAt: string;
  committedAt: string | null;
  acknowledgement: string | null;
  insertedCount: number;
  duplicateCount: number;
  counts: { total: number; errors: number; warnings: number; duplicates: number; ready: number };
  rows: ImportRowFeedback[];
  page: number;
  hasMore: boolean;
}