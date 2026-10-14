import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  appendPromotionDraftRevision,
  getPromotion,
  PromotionConflictError,
  PromotionForbiddenError,
  PromotionNotFoundError,
  PromotionRevisionInput,
  promotionRevisionInputSchema,
  PromotionValidationError,
  WorkspaceAccessError,
} from "@/lib/promotion-service";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) {
    return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  }
  const promotion = await getPromotion(database, userId, id);
  if (!promotion) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  return Response.json({ promotion });
}

export async function PATCH(
  request: Request,
  context: RouteContext<"/api/v1/promotions/[id]">,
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
  const parsed = promotionRevisionInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte zadané údaje a očekávanou revizi.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  const headerVersion = parseIfMatch(request.headers.get("if-match"));
  if (headerVersion === null || (parsed.data.expectedVersion !== undefined
    && headerVersion !== undefined && parsed.data.expectedVersion !== headerVersion)) {
    return apiError(400, "VALIDATION_FAILED", "If-Match musí odpovídat očekávanému číslu revize.");
  }
  const expectedVersion = parsed.data.expectedVersion ?? headerVersion;
  if (expectedVersion === undefined) {
    return apiError(400, "VALIDATION_FAILED", "Očekávanou revizi pošlete v If-Match nebo expectedVersion.");
  }

  try {
    const promotion = await appendPromotionDraftRevision(
      database, userId, id, { ...parsed.data, expectedVersion } as PromotionRevisionInput & { expectedVersion: number },
    );
    return Response.json({ promotion });
  } catch (error) {
    if (error instanceof WorkspaceAccessError || error instanceof PromotionNotFoundError) {
      return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
    }
    if (error instanceof PromotionForbiddenError) {
      return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění měnit koncept.");
    }
    if (error instanceof PromotionValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof PromotionConflictError) {
      return Response.json({
        error: {
          code: "REVISION_CONFLICT",
          message: "Koncept byl mezitím změněn. Načtěte aktuální revizi.",
          currentRevisionId: error.currentRevisionId,
          currentRevisionNo: error.currentRevisionNo,
        },
      }, { status: 409 });
    }
    throw error;
  }
}

function parseIfMatch(value: string | null): number | undefined | null {
  if (value === null) return undefined;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim());
  if (!match) return null;
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}