import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { issueApiError, issueHttpError, privateIssueJson } from "@/lib/issue-http";
import { getReasonCatalog } from "@/lib/issue-service";

export const runtime = "nodejs";

export async function GET() {
  try {
    if (!await currentUserId()) return issueApiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
    return privateIssueJson({ catalog: await getReasonCatalog(database) });
  } catch (error) { return issueHttpError(error); }
}
