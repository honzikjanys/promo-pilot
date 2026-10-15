import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ApprovalConflictError,
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  ApprovalValidationError,
  approvalDecisionInputSchema,
  decideApprovalRequest,
} from "@/lib/approval-service";

export async function POST(
  request: Request,
  context: { params: Promise<{ requestId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { requestId } = await context.params;
  if (!z.uuid().safeParse(requestId).success) return apiError(404, "NOT_FOUND", "Schvalovací požadavek nebyl nalezen.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = approvalDecisionInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Vrácení a zamítnutí vyžaduje důvod; zkontrolujte také verzi požadavku.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const decision = await decideApprovalRequest(database, userId, requestId, parsed.data);
    return Response.json({ decision });
  } catch (error) {
    if (error instanceof ApprovalNotFoundError) return apiError(404, "NOT_FOUND", "Schvalovací požadavek nebyl nalezen.");
    if (error instanceof ApprovalForbiddenError) return apiError(403, "FORBIDDEN", error.message);
    if (error instanceof ApprovalValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof ApprovalConflictError) {
      return Response.json({
        error: { code: "REVISION_CONFLICT", message: "Požadavek již změnil jiný uživatel. Obnovte stránku.", currentVersion: error.currentVersion },
      }, { status: 409 });
    }
    throw error;
  }
}