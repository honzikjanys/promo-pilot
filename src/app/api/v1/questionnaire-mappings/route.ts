import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  getEffectiveQuestionnaireMapping,
  promotionTypes,
  questionnaireMappingInputSchema,
  QuestionnaireAccessError,
  QuestionnaireForbiddenError,
  QuestionnaireNotFoundError,
  setQuestionnaireMapping,
} from "@/lib/questionnaire-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const params = new URL(request.url).searchParams;
  const workspaceId = z.uuid().safeParse(params.get("workspaceId"));
  const promotionType = z.enum(promotionTypes).safeParse(params.get("promotionType"));
  if (!workspaceId.success || !promotionType.success) {
    return apiError(400, "VALIDATION_FAILED", "Vyberte pracovní prostor a platný typ promoce.");
  }
  try {
    return NextResponse.json({ mapping: await getEffectiveQuestionnaireMapping(database, userId, workspaceId.data, promotionType.data) });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    throw error;
  }
}

export async function PUT(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = questionnaireMappingInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Odešlete platné mapování, NONE nebo INHERIT.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    await setQuestionnaireMapping(database, userId, parsed.data);
    const mapping = await getEffectiveQuestionnaireMapping(
      database, userId, parsed.data.workspaceId, parsed.data.promotionType,
    );
    return NextResponse.json({ mapping });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError || error instanceof QuestionnaireNotFoundError) {
      return apiError(404, "NOT_FOUND", "Pracovní prostor nebo publikovaná verze nebyla nalezena.");
    }
    if (error instanceof QuestionnaireForbiddenError) return apiError(403, "FORBIDDEN", "Mapování může měnit pouze správce klienta.");
    throw error;
  }
}