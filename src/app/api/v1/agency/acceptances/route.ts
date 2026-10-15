import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { AgencyForbiddenError, AgencyNotFoundError, listAssignedAgencyAcceptances } from "@/lib/agency-service";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  try {
    return Response.json({ acceptances: await listAssignedAgencyAcceptances(database, userId) });
  } catch (error) {
    if (error instanceof AgencyNotFoundError) return apiError(404, "NOT_FOUND", "Agenturní členství nebylo nalezeno.");
    if (error instanceof AgencyForbiddenError) return apiError(403, "FORBIDDEN", "K přijetím mají přístup jen přiřazení koordinátoři.");
    throw error;
  }
}