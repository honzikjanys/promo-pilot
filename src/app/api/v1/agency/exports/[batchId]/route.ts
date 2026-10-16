import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { ExportForbiddenError, ExportNotFoundError, getAgencyExportBatch } from "@/lib/promotion-export-service";

export async function GET(
  _request: Request,
  context: { params: Promise<{ batchId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { batchId } = await context.params;
  if (!z.uuid().safeParse(batchId).success) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
  try {
    const batch = await getAgencyExportBatch(database, userId, batchId);
    return Response.json({ batch }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof ExportNotFoundError) return apiError(404, "NOT_FOUND", "Exportní dávka nebyla nalezena.");
    if (error instanceof ExportForbiddenError) return apiError(403, "FORBIDDEN", "Detail exportu není dostupný této roli.");
    throw error;
  }
}