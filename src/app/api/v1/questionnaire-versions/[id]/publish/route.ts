import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  publishQuestionnaireVersion,
  publishQuestionnaireVersionSchema,
  QuestionnaireAccessError,
  QuestionnaireConflictError,
  QuestionnaireForbiddenError,
  QuestionnaireNotFoundError,
  QuestionnaireValidationError,
} from "@/lib/questionnaire-service";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Verze dotazníku nebyla nalezena.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = publishQuestionnaireVersionSchema.safeParse(body);
  if (!parsed.success) return apiError(400, "VALIDATION_FAILED", "Odešlete očekávanou verzi konceptu.");
  try {
    return NextResponse.json({ version: await publishQuestionnaireVersion(database, userId, id, parsed.data.expectedVersion) });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError || error instanceof QuestionnaireNotFoundError) {
      return apiError(404, "NOT_FOUND", "Verze dotazníku nebyla nalezena.");
    }
    if (error instanceof QuestionnaireForbiddenError) return apiError(403, "FORBIDDEN", "Šablony může spravovat pouze správce klienta.");
    if (error instanceof QuestionnaireConflictError) return apiError(409, "REVISION_CONFLICT", "Koncept byl změněn nebo publikován; načtěte aktuální stav.");
    if (error instanceof QuestionnaireValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof z.ZodError) return apiError(400, "VALIDATION_FAILED", "Definice dotazníku není platná.");
    throw error;
  }
}