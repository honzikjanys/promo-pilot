import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  listPromotionRevisions,
  promotionRevisionListQuerySchema,
} from "@/lib/promotion-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) {
    return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  }
  const params = new URL(request.url).searchParams;
  const paging = promotionRevisionListQuerySchema.safeParse({
    page: params.get("page") ?? undefined,
    pageSize: params.get("pageSize") ?? undefined,
  });
  if (!paging.success) {
    return apiError(400, "VALIDATION_FAILED", "Číslo stránky musí být kladné a pageSize v rozsahu 1 až 100.");
  }
  const history = await listPromotionRevisions(database, userId, id, paging.data);
  if (!history) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  return Response.json(history);
}