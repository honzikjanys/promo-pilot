import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ApprovalConflictError,
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  ApprovalValidationError,
  submitPromotionForApproval,
} from "@/lib/approval-service";

const submitSchema = z.object({ expectedRevisionNo: z.number().int().positive() }).strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = submitSchema.safeParse(body);
  if (!parsed.success) return apiError(400, "VALIDATION_FAILED", "Očekávané číslo revize je povinné.");
  try {
    const approval = await submitPromotionForApproval(database, userId, id, parsed.data.expectedRevisionNo);
    return Response.json({ approval }, { status: 201 });
  } catch (error) {
    if (error instanceof ApprovalNotFoundError) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
    if (error instanceof ApprovalForbiddenError) return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění odesílat akce.");
    if (error instanceof ApprovalValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof ApprovalConflictError) {
      return Response.json({
        error: { code: "REVISION_CONFLICT", message: "Koncept byl mezitím změněn. Načtěte aktuální revizi.", currentRevisionNo: error.currentVersion },
      }, { status: 409 });
    }
    throw error;
  }
}