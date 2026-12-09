import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { importApiError, importHttpError, privateImportJson } from "@/lib/status-import-http";
import { ImportInputError } from "@/lib/status-import-parser";
import { listImportProfiles, requireImportAssignment, saveImportProfile } from "@/lib/status-import-service";

export const runtime = "nodejs";
const querySchema = z.object({
  workspaceId: z.uuid(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  profileId: z.uuid().optional(),
}).strict();

async function bodyJson(request: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new ImportInputError("Očekáván JSON.");
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > 65536)) throw new ImportInputError("Profil překračuje limit.");
  const reader = request.body?.getReader();
  if (!reader) throw new ImportInputError("Chybí profil.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) { await reader.cancel(); throw new ImportInputError("Profil překračuje limit."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ImportInputError("Neplatný JSON profilu."); }
}

export async function GET(request: Request) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success || query.data.profileId) throw new ImportInputError("Neplatné parametry.");
    return privateImportJson(await listImportProfiles(database, userId, query.data.workspaceId, query.data.page));
  } catch (error) { return importHttpError(error); }
}

async function write(request: Request, update: boolean) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success || !!query.data.profileId !== update) throw new ImportInputError("Neplatné parametry.");
    await requireImportAssignment(database, userId, query.data.workspaceId);
    const input = await bodyJson(request);
    const profile = await saveImportProfile(database, userId, query.data.workspaceId, input, query.data.profileId);
    return privateImportJson({ profile }, update ? 200 : 201);
  } catch (error) { return importHttpError(error); }
}
export const POST = (request: Request) => write(request, false);
export const PUT = (request: Request) => write(request, true);
