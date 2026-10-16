import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { importApiError, importHttpError, privateImportJson } from "@/lib/status-import-http";
import { getStatusImport } from "@/lib/status-import-service";

export async function GET(request: Request, context: { params: Promise<{ batchId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { batchId } = await context.params;
    if (!z.uuid().safeParse(batchId).success) return importApiError(404, "NOT_FOUND", "Import nebyl nalezen.");
    const query = z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) }).strict().safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) return importApiError(400, "VALIDATION_FAILED", "Neplatná stránka.");
    return privateImportJson({ batch: await getStatusImport(database, userId, batchId, query.data.page) });
  }
  catch (error) { return importHttpError(error); }
}