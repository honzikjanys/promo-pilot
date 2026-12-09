import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { issueApiError, issueHttpError, issueJsonBody, privateIssueJson } from "@/lib/issue-http";
import { commandIssue, getIssueTimeline, IssueInputError } from "@/lib/issue-service";

export const runtime = "nodejs";
const paramsSchema = z.uuid();
const patchSchema = z.object({ expectedVersion: z.number().int().min(1), command: z.unknown() }).strict();

export async function GET(_request: Request, context: { params: Promise<{ issueId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { issueId } = await context.params;
    if (!paramsSchema.safeParse(issueId).success) return issueApiError(404, "NOT_FOUND", "Záznam nebyl nalezen.");
    return privateIssueJson(await getIssueTimeline(database, userId, issueId));
  } catch (error) { return issueHttpError(error); }
}

export async function PATCH(request: Request, context: { params: Promise<{ issueId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { issueId } = await context.params;
    if (!paramsSchema.safeParse(issueId).success) return issueApiError(404, "NOT_FOUND", "Záznam nebyl nalezen.");
    const parsed = patchSchema.safeParse(await issueJsonBody(request));
    if (!parsed.success) throw new IssueInputError("Příkaz musí obsahovat expectedVersion a command.");
    return privateIssueJson({ issue: await commandIssue(database, userId, issueId, parsed.data.expectedVersion, parsed.data.command) });
  } catch (error) { return issueHttpError(error); }
}
