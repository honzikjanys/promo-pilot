import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  AgencyConflictError,
  AgencyForbiddenError,
  AgencyNotFoundError,
  AgencyValidationError,
  agencyDecisionInputSchema,
  decideAgencyAcceptance,
} from "@/lib/agency-service";

export async function POST(
  request: Request,
  context: { params: Promise<{ acceptanceId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { acceptanceId } = await context.params;
  if (!z.uuid().safeParse(acceptanceId).success) return apiError(404, "NOT_FOUND", "Přijetí nebylo nalezeno.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = agencyDecisionInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte stav, verzi a povinný důvod.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const decision = await decideAgencyAcceptance(database, userId, acceptanceId, parsed.data);
    return Response.json({ decision });
  } catch (error) {
    if (error instanceof AgencyNotFoundError) return apiError(404, "NOT_FOUND", "Přijetí nebylo nalezeno.");
    if (error instanceof AgencyForbiddenError) return apiError(403, "FORBIDDEN", "Tato akce vyžaduje přiřazenou agenturní roli.");
    if (error instanceof AgencyValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof AgencyConflictError) {
      return Response.json({
        error: { code: "REVISION_CONFLICT", message: "Přijetí změnil jiný uživatel. Obnovte stránku.", currentVersion: error.currentVersion },
      }, { status: 409 });
    }
    throw error;
  }
}