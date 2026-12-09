import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { issueApiError, issueHttpError, issueJsonBody, privateIssueJson, uuidSchema } from "@/lib/issue-http";
import { addObservationReasons, listObservationReasons } from "@/lib/issue-service";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ observationId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { observationId } = await context.params;
    if (!uuidSchema.safeParse(observationId).success) return issueApiError(404, "NOT_FOUND", "Pozorování nebylo nalezeno.");
    return privateIssueJson(await listObservationReasons(database, userId, observationId));
  } catch (error) { return issueHttpError(error); }
}

export async function POST(request: Request, context: { params: Promise<{ observationId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { observationId } = await context.params;
    if (!uuidSchema.safeParse(observationId).success) return issueApiError(404, "NOT_FOUND", "Pozorování nebylo nalezeno.");
    return privateIssueJson(await addObservationReasons(database, userId, observationId, await issueJsonBody(request)), 201);
  } catch (error) { return issueHttpError(error); }
}
