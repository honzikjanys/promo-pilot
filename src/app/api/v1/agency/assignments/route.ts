import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  AgencyForbiddenError,
  AgencyNotFoundError,
  AgencyValidationError,
  agencyAssignmentInputSchema,
  assignAgencyCoordinator,
  listAgencyAssignments,
} from "@/lib/agency-service";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  try {
    return Response.json({ assignments: await listAgencyAssignments(database, userId) });
  } catch (error) {
    if (error instanceof AgencyNotFoundError) return apiError(404, "NOT_FOUND", "Agenturní členství nebylo nalezeno.");
    if (error instanceof AgencyForbiddenError) return apiError(403, "FORBIDDEN", "Pouze správce agentury může spravovat přiřazení.");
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
  const parsed = agencyAssignmentInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte e-mail a pracovní prostor.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const assignment = await assignAgencyCoordinator(database, userId, parsed.data);
    return Response.json({ assignment }, { status: 201 });
  } catch (error) {
    if (error instanceof AgencyNotFoundError) return apiError(404, "NOT_FOUND", "Existující uživatel nebo pracovní prostor nebyl nalezen.");
    if (error instanceof AgencyForbiddenError) return apiError(403, "FORBIDDEN", "Pouze správce agentury může přiřazovat koordinátory.");
    if (error instanceof AgencyValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    throw error;
  }
}