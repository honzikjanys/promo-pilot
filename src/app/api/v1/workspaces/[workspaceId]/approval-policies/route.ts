import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  ApprovalValidationError,
  approvalPolicyInputSchema,
  getApprovalPolicyContext,
  setApprovalPolicy,
} from "@/lib/approval-service";
import { promotionTypes } from "@/lib/questionnaire-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { workspaceId } = await context.params;
  if (!z.uuid().safeParse(workspaceId).success) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
  const type = z.enum(promotionTypes).safeParse(new URL(request.url).searchParams.get("type"));
  if (!type.success) return apiError(400, "VALIDATION_FAILED", "Zvolte platný typ promoce.");
  try {
    const policy = await getApprovalPolicyContext(database, userId, workspaceId, type.data);
    return Response.json(policy);
  } catch (error) {
    if (error instanceof ApprovalNotFoundError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    throw error;
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { workspaceId } = await context.params;
  if (!z.uuid().safeParse(workspaceId).success) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = approvalPolicyInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte typ akce, kroky a přiřazené schvalovatele.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const policy = await setApprovalPolicy(database, userId, workspaceId, parsed.data);
    return Response.json({ policy }, { status: 201 });
  } catch (error) {
    if (error instanceof ApprovalNotFoundError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    if (error instanceof ApprovalForbiddenError) return apiError(403, "FORBIDDEN", "Schvalovací pravidla smí měnit pouze správce klienta.");
    if (error instanceof ApprovalValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    throw error;
  }
}