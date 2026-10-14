import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  createQuestionnaire,
  createQuestionnaireSchema,
  listQuestionnaires,
  QuestionnaireAccessError,
  QuestionnaireForbiddenError,
} from "@/lib/questionnaire-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const workspaceId = z.uuid().safeParse(new URL(request.url).searchParams.get("workspaceId"));
  if (!workspaceId.success) return apiError(400, "VALIDATION_FAILED", "Vyberte platný pracovní prostor.");
  try {
    return NextResponse.json({ questionnaires: await listQuestionnaires(database, userId, workspaceId.data) });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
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
  const parsed = createQuestionnaireSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte údaje šablony a její definici.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    return NextResponse.json({ questionnaire: await createQuestionnaire(database, userId, parsed.data) }, { status: 201 });
  } catch (error) {
    if (error instanceof QuestionnaireAccessError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    if (error instanceof QuestionnaireForbiddenError) return apiError(403, "FORBIDDEN", "Klientské šablony může spravovat pouze správce klienta.");
    if (isUniqueViolation(error)) return apiError(409, "QUESTIONNAIRE_KEY_CONFLICT", "Klíč šablony už v tomto pracovním prostoru existuje.");
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}