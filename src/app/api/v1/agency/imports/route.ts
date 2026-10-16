import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { importLimits, ImportInputError } from "@/lib/status-import-parser";
import { boundedImportBody, importApiError, importHttpError, importQuerySchema, privateImportJson, uploadOptionsSchema } from "@/lib/status-import-http";
import { inspectStatusImport, listImportWorkspaces, listStatusImports, listStatusObservations, previewStatusImport, requireImportAssignment } from "@/lib/status-import-service";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const query = importQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) return importApiError(400, "VALIDATION_FAILED", "Neplatné parametry přehledu.");
    if (!query.data.workspaceId) return privateImportJson({ workspaces: await listImportWorkspaces(database, userId) });
    const { workspaceId, page, observationPage, history } = query.data;
    const [imports, observations] = await Promise.all([
      listStatusImports(database, userId, workspaceId, page),
      listStatusObservations(database, userId, workspaceId, observationPage, history === "true"),
    ]);
    return privateImportJson({ imports, observations });
  } catch (error) { return importHttpError(error); }
}

export async function POST(request: Request) {
  try {
    const userId = await currentUserId();
    if (!userId) return importApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const query = importQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success || !query.data.workspaceId) return importApiError(400, "VALIDATION_FAILED", "Vyberte pracovní prostor.");
    const workspaceId = query.data.workspaceId;
    await requireImportAssignment(database, userId, workspaceId);
    const body = await boundedImportBody(request);
    const file = body.get("file");
    if (!(file instanceof File) || !file.size || file.size > importLimits.bytes) throw new ImportInputError("Vyberte soubor do 5 MiB.");
    const entries = [...body.entries()];
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new ImportInputError("Duplicitní pole uploadu.");
    const options = uploadOptionsSchema.safeParse(Object.fromEntries(entries.filter(([key]) => key !== "file")));
    if (!options.success) throw new ImportInputError("Neplatné parametry uploadu.");
    const input = options.data;
    if (!(input.format === "CSV" ? /\.csv$/i : /\.xlsx$/i).test(file.name)) throw new ImportInputError("Přípona musí odpovídat vybranému CSV/XLSX formátu; XLSM není podporován.");
    const bytes = Buffer.from(await file.arrayBuffer());
    if (input.action === "inspect") return privateImportJson(await inspectStatusImport(database, userId, workspaceId, bytes, input));
    let mapping: unknown;
    try { mapping = JSON.parse(input.mapping ?? ""); } catch { throw new ImportInputError("Chybí platné mapování."); }
    return privateImportJson({ batch: await previewStatusImport(database, userId, workspaceId, bytes, input, mapping) }, 201);
  } catch (error) { return importHttpError(error); }
}