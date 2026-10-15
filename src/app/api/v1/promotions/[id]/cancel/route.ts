import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  createPromotionCancellation,
  promotionCancellationInputSchema,
  PromotionConflictError,
  PromotionForbiddenError,
  PromotionNotFoundError,
  PromotionValidationError,
  WorkspaceAccessError,
} from "@/lib/promotion-service";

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
  const parsed = promotionCancellationInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zadejte důvod zrušení a aktuální revizi.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }

  try {
    const promotion = await createPromotionCancellation(database, userId, id, parsed.data);
    return Response.json({ promotion }, { status: 201 });
  } catch (error) {
    if (error instanceof WorkspaceAccessError || error instanceof PromotionNotFoundError) {
      return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
    }
    if (error instanceof PromotionForbiddenError) {
      return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění navrhnout zrušení.");
    }
    if (error instanceof PromotionValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof PromotionConflictError) {
      return Response.json({
        error: {
          code: "REVISION_CONFLICT",
          message: "Promoce byla mezitím změněna. Načtěte aktuální revizi.",
          currentRevisionId: error.currentRevisionId,
          currentRevisionNo: error.currentRevisionNo,
        },
      }, { status: 409 });
    }
    throw error;
  }
}