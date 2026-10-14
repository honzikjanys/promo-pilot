import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  getQuestionnaireVersion,
  QuestionnaireAccessError,
  QuestionnaireConflictError,
  QuestionnaireForbiddenError,
  QuestionnaireNotFoundError,
  updateQuestionnaireVersion,
  updateQuestionnaireVersionSchema,
} from "@/lib/questionnaire-service";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  const workspaceId = z.uuid().safeParse(new URL(request.url).searchParams.get("workspaceId"));
  if (!z.uuid().safeParse(id).success || !workspaceId.success) {
    return apiError(404, "NOT_FOUND", "Verze dotazníku nebyla nalezena.");
  }
  try {
    return NextResponse.json({
      version: await getQuestionnaireVersion(database, userId, workspaceId.data, id),
    });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError || error instanceof QuestionnaireNotFoundError) {
      return apiError(404, "NOT_FOUND", "Verze dotazníku nebyla nalezena.");
    }
    throw error;
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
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
  const parsed = updateQuestionnaireVersionSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Odešlete očekávanou verzi a platnou definici.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    return NextResponse.json({ version: await updateQuestionnaireVersion(database, userId, id, parsed.data) });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError || error instanceof QuestionnaireNotFoundError) {
      return apiError(404, "NOT_FOUND", "Verze dotazníku nebyla nalezena.");
    }
    if (error instanceof QuestionnaireForbiddenError) return apiError(403, "FORBIDDEN", "Šablony může spravovat pouze správce klienta.");
    if (error instanceof QuestionnaireConflictError) return apiError(409, "REVISION_CONFLICT", "Verze byla změněna nebo publikována; načtěte aktuální stav.");
    throw error;
  }
}