import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { commitImportSchema } from "@/lib/status-import-contract";
import { importApiError, importHttpError, privateImportJson } from "@/lib/status-import-http";
import { commitStatusImport } from "@/lib/status-import-service";

export async function POST(request: Request, context: { params: Promise<{ batchId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { batchId } = await context.params;
    if (!z.uuid().safeParse(batchId).success) return importApiError(404, "NOT_FOUND", "Import nebyl nalezen.");
    let body: unknown;
    try {
      const reader = request.body?.getReader();
      if (!reader) throw new Error();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 8192) { await reader.cancel(); throw new Error(); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch { return importApiError(400, "VALIDATION_FAILED", "Neplatné nebo příliš velké potvrzení."); }
    const parsed = commitImportSchema.safeParse(body);
    if (!parsed.success) return importApiError(400, "VALIDATION_FAILED", "Potvrzení vyžaduje verzi, idempotency klíč a režim ATOMIC.");
    return privateImportJson({ batch: await commitStatusImport(database, userId, batchId, parsed.data) });
  }
  catch (error) { return importHttpError(error); }
}