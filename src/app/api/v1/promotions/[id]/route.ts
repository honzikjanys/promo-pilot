import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { getPromotion } from "@/lib/promotion-service";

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