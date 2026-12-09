import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { issueApiError, issueHttpError, issueJsonBody, privateIssueJson } from "@/lib/issue-http";
import { createCurrentIssue, IssueInputError, listIssueCandidates, listIssues } from "@/lib/issue-service";

export const runtime = "nodejs";
const paramsSchema = z.uuid();
const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  resource: z.enum(["issues", "candidates"]).default("issues"),
}).strict();

export async function GET(request: Request, context: { params: Promise<{ promotionId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { promotionId } = await context.params;
    if (!paramsSchema.safeParse(promotionId).success) return issueApiError(404, "NOT_FOUND", "Akce nebyla nalezena.");
    const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) throw new IssueInputError("Neplatná stránka.");
    if (query.data.resource === "candidates") {
      return privateIssueJson(await listIssueCandidates(database, userId, promotionId, query.data.page));
    }
    return privateIssueJson(await listIssues(database, userId, promotionId, query.data.page));
  } catch (error) { return issueHttpError(error); }
}

export async function POST(request: Request, context: { params: Promise<{ promotionId: string }> }) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const { promotionId } = await context.params;
    if (!paramsSchema.safeParse(promotionId).success) return issueApiError(404, "NOT_FOUND", "Akce nebyla nalezena.");
    return privateIssueJson({ issue: await createCurrentIssue(database, userId, promotionId, await issueJsonBody(request)) }, 201);
  } catch (error) { return issueHttpError(error); }
}
