import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { ApprovalNotFoundError, getPromotionApprovalOverview } from "@/lib/approval-service";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
  try {
    const approval = await getPromotionApprovalOverview(database, userId, id);
    return Response.json({ approval });
  } catch (error) {
    if (error instanceof ApprovalNotFoundError) return apiError(404, "NOT_FOUND", "Promoce nebyla nalezena.");
    throw error;
  }
}