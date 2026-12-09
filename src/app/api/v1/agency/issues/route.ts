import { z } from "zod";
import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { issueApiError, issueHttpError, privateIssueJson } from "@/lib/issue-http";
import { IssueInputError, listAgencyIssues } from "@/lib/issue-service";

export const runtime = "nodejs";
const querySchema = z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) }).strict();

export async function GET(request: Request) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) throw new IssueInputError("Neplatná stránka.");
    return privateIssueJson(await listAgencyIssues(database, userId, query.data.page));
  } catch (error) { return issueHttpError(error); }
}
