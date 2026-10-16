import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ExportConflictError,
  ExportForbiddenError,
  ExportNotFoundError,
  downloadAgencyExport,
} from "@/lib/promotion-export-service";

export async function POST(
  _request: Request,
  context: { params: Promise<{ batchId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { batchId } = await context.params;
  if (!z.uuid().safeParse(batchId).success) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
  try {
    const artifact = await downloadAgencyExport(database, userId, batchId);
    return new Response(new Uint8Array(artifact.bytes), {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": `attachment; filename="${artifact.filename}"`,
        "Content-Length": String(artifact.bytes.byteLength),
        "Content-Type": artifact.mimeType,
        "X-Content-SHA256": artifact.sha256,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof ExportNotFoundError) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
    if (error instanceof ExportForbiddenError) return apiError(403, "FORBIDDEN", "Stažení není dostupné této roli.");
    if (error instanceof ExportConflictError) return apiError(409, "EXPORT_CONFLICT", "Tuto exportní dávku nelze stáhnout.");
    throw error;
  }
}