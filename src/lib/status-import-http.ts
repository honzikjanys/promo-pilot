import { z } from "zod";
import { ImportInputError, importLimits } from "@/lib/status-import-parser";
import { ImportConflictError, ImportForbiddenError, ImportNotFoundError } from "@/lib/status-import-service";

export const importQuerySchema = z.object({
  workspaceId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  observationPage: z.coerce.number().int().min(1).max(1000).default(1),
  history: z.enum(["true", "false"]).default("false"),
}).strict();
export const uploadOptionsSchema = z.object({
  action: z.enum(["inspect", "preview"]),
  format: z.enum(["CSV", "XLSX"]),
  delimiter: z.enum([",", ";", "\t"]).optional(),
  worksheet: z.string().min(1).max(100).optional(),
  mapping: z.string().max(32_000).optional(),
}).strict();
export const privateImportJson = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
export const importApiError = (status: number, code: string, message: string) => privateImportJson({ error: { code, message } }, status);

export function importHttpError(error: unknown): Response {
  if (error instanceof ImportForbiddenError) return importApiError(403, "FORBIDDEN", error.message);
  if (error instanceof ImportNotFoundError) return importApiError(404, "NOT_FOUND", "Import nebyl nalezen.");
  if (error instanceof ImportConflictError) return importApiError(409, "IMPORT_CONFLICT", error.message);
  if (error instanceof ImportInputError) return importApiError(400, "VALIDATION_FAILED", error.message);
  return importApiError(500, "INTERNAL_ERROR", "Import se nepodařilo zpracovat.");
}

export async function boundedImportBody(request: Request): Promise<FormData> {
  const limit = importLimits.bytes + 256 * 1024;
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data;") || contentType.length > 256) throw new ImportInputError("Očekáván multipart upload.");
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new ImportInputError("Upload překračuje limit 5 MiB.");
  const reader = request.body?.getReader();
  if (!reader) throw new ImportInputError("Chybí soubor.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new ImportInputError("Upload překračuje limit 5 MiB."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return await new Response(Buffer.concat(chunks), { headers: { "content-type": contentType } }).formData(); }
  catch { throw new ImportInputError("Poškozený multipart upload."); }
}