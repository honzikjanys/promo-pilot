import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ExportConflictError,
  ExportForbiddenError,
  ExportNotFoundError,
  ExportValidationError,
  confirmAgencyExportUpload,
  confirmExportInputSchema,
} from "@/lib/promotion-export-service";

export async function POST(
  request: Request,
  context: { params: Promise<{ batchId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { batchId } = await context.params;
  if (!z.uuid().safeParse(batchId).success) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = confirmExportInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Potvrzení vyžaduje očekávaný stav DOWNLOADED.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const confirmation = await confirmAgencyExportUpload(database, userId, batchId, parsed.data);
    return Response.json({ confirmation }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof ExportNotFoundError) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
    if (error instanceof ExportForbiddenError) return apiError(403, "FORBIDDEN", "Potvrzení není dostupné této roli.");
    if (error instanceof ExportValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof ExportConflictError) {
      return Response.json({
        error: { code: "EXPORT_CONFLICT", message: "Potvrdit lze pouze staženou dávku.", currentStatus: error.currentStatus },
      }, { status: 409 });
    }
    throw error;
  }
}