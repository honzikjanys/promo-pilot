import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { AgencyForbiddenError, AgencyNotFoundError, removeAgencyAssignment } from "@/lib/agency-service";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ assignmentId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { assignmentId } = await context.params;
  if (!z.uuid().safeParse(assignmentId).success) return apiError(404, "NOT_FOUND", "Přiřazení nebylo nalezeno.");
  try {
    await removeAgencyAssignment(database, userId, assignmentId);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof AgencyNotFoundError) return apiError(404, "NOT_FOUND", "Přiřazení nebylo nalezeno.");
    if (error instanceof AgencyForbiddenError) return apiError(403, "FORBIDDEN", "Pouze správce agentury může měnit přiřazení.");
    throw error;
  }
}