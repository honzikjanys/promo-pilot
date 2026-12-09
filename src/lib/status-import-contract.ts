import { z } from "zod";

export const BUSINESS_TIME_ZONE = "Europe/Prague";

export const canonicalStatuses = ["OK", "PARTIAL", "ISSUE", "UNKNOWN", "NOT_APPLICABLE"] as const;
export const importFields = ["promotion_code", "promotion_id", "store_code", "chain_code", "store_id", "observed_at", "status", "source_record_id", "promotion_revision", "questionnaire_revision", "reason_code", "reason_text", "evidence_url"] as const;
export type ImportField = typeof importFields[number];
export type CanonicalStatus = typeof canonicalStatuses[number];
export const xlsxTimeSchema = z.discriminatedUnion("precision", [
  z.object({ precision: z.literal("DATE") }).strict(),
  z.object({ precision: z.literal("TIMESTAMP"), offset: z.string().regex(/^(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/).refine((value) => value !== "-00:00") }).strict(),
]);
export type XlsxTime = z.infer<typeof xlsxTimeSchema>;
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
  xlsxTime: xlsxTimeSchema.optional(),
  mode: z.literal("ATOMIC"),
  correction: z.object({
    expectedObservationId: z.uuid(),
    reason: z.string().trim().min(10).max(2000),
  }).strict().optional(),
}).strict();
export type ImportMapping = z.infer<typeof importMappingSchema>;
// Corrections refer to one observation and must never be reused as a profile.
export const profileMappingSchema = importMappingSchema.omit({ correction: true });
export const profileFileSelectionSchema = z.discriminatedUnion("format", [
  z.object({ format: z.literal("CSV"), delimiter: z.enum([",", ";", "\t"]).optional() }).strict(),
  z.object({ format: z.literal("XLSX"), worksheet: z.string().min(1).max(100) }).strict(),
]);
const importProfileObjectSchema = z.object({
  name: z.string().trim().min(1).max(100),
  mapping: profileMappingSchema,
  fileSelection: profileFileSelectionSchema,
}).strict();
const compatibleProfile = (value: { mapping: { xlsxTime?: XlsxTime }; fileSelection: { format: string } }) =>
  value.fileSelection.format === "XLSX" || !value.mapping.xlsxTime;
export const importProfileInputSchema = importProfileObjectSchema.refine(compatibleProfile, "Volba excelového času je určena pouze pro XLSX.");
export const updateImportProfileInputSchema = importProfileObjectSchema.extend({ expectedVersion: z.number().int().positive() }).refine(compatibleProfile, "Volba excelového času je určena pouze pro XLSX.");
export type ImportProfileInput = z.infer<typeof importProfileInputSchema>;
export interface ImportProfile extends ImportProfileInput {
  id: string;
  version: number;
}
export function profileFormValues(profile: ImportProfile) {
  return {
    format: profile.fileSelection.format,
    delimiter: profile.fileSelection.format === "CSV" ? profile.fileSelection.delimiter ?? "auto" : "auto",
    worksheet: profile.fileSelection.format === "XLSX" ? profile.fileSelection.worksheet : "",
    source: profile.mapping.sourceSystem,
    columns: { ...profile.mapping.columns },
    statuses: { ...profile.mapping.statuses },
    xlsxTime: profile.mapping.xlsxTime ? { ...profile.mapping.xlsxTime } : undefined,
  };
}
export function mergeProfileStatuses(saved: Record<string, CanonicalStatus | "">, discovered: Record<string, CanonicalStatus | "">) {
  return { ...discovered, ...saved };
}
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
  correctionOf?: string;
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
  fileSelection: { format: "CSV" | "XLSX"; delimiter?: string; worksheet?: string; xlsxTime?: XlsxTime };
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
