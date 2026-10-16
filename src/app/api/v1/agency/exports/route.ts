import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ExportCapabilityError,
  ExportConflictError,
  ExportEligibilityError,
  ExportForbiddenError,
  ExportNotFoundError,
  ExportValidationError,
  generateAgencyExport,
  generateExportInputSchema,
  exportListInputSchema,
  listAgencyExportData,
} from "@/lib/promotion-export-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const parsed = exportListInputSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return apiError(400, "VALIDATION_FAILED", "Neplatná stránka historie exportů.");
  try {
    return Response.json(await listAgencyExportData(database, userId, parsed.data), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof ExportNotFoundError) return apiError(404, "NOT_FOUND", "Exportní přehled nebyl nalezen.");
    if (error instanceof ExportForbiddenError) return apiError(403, "FORBIDDEN", "Exporty jsou dostupné pouze přiřazeným koordinátorům.");
    throw error;
  }
}

export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = generateExportInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte revizi a exportní profil.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const batch = await generateAgencyExport(database, userId, parsed.data);
    return Response.json({ batch }, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof ExportNotFoundError) return apiError(404, "NOT_FOUND", "Exportní vstup nebyl nalezen.");
    if (error instanceof ExportForbiddenError) return apiError(403, "FORBIDDEN", "Export vyžaduje přiřazeného agenturního koordinátora.");
    if (error instanceof ExportValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof ExportCapabilityError) return apiError(422, "CAPABILITY_UNSUPPORTED", error.message);
    if (error instanceof ExportEligibilityError) return apiError(409, "EXPORT_NOT_ELIGIBLE", error.message);
    if (error instanceof ExportConflictError) {
      return Response.json({ error: { code: "EXPORT_CONFLICT", message: "Revize nebo stav dávky se změnil." } }, { status: 409 });
    }
    throw error;
  }
}