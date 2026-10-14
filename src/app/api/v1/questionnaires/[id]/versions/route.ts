import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  createQuestionnaireVersion,
  createQuestionnaireVersionSchema,
  QuestionnaireAccessError,
  QuestionnaireForbiddenError,
  QuestionnaireNotFoundError,
} from "@/lib/questionnaire-service";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Šablona nebyla nalezena.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = createQuestionnaireVersionSchema.safeParse(body);
  if (!parsed.success) return apiError(400, "VALIDATION_FAILED", "Vyberte platný pracovní prostor.");
  try {
    return NextResponse.json({ version: await createQuestionnaireVersion(database, userId, id, parsed.data.workspaceId) }, { status: 201 });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError || error instanceof QuestionnaireNotFoundError) {
      return apiError(404, "NOT_FOUND", "Šablona nebyla nalezena.");
    }
    if (error instanceof QuestionnaireForbiddenError) return apiError(403, "FORBIDDEN", "Šablony může spravovat pouze správce klienta.");
    throw error;
  }
}