import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { addRecordComment, listRecordComments, CommentForbidden, CommentInputError, CommentNotFound } from "@/lib/comment-service";
import { issueJsonBody, privateIssueJson, issueApiError } from "@/lib/issue-http";
import { IssueInputError } from "@/lib/issue-service";

type Context = { params: Promise<{ promotionId: string }> };

async function handle(request: Request, context: Context, write: boolean) {
  try {
    const userId = await currentUserId();
    if (!userId) return issueApiError(401, "UNAUTHENTICATED", "Nejprve se přihlaste.");
    const { promotionId } = await context.params;
    if (write) return privateIssueJson({
      comment: await addRecordComment(database, userId, "promotions", promotionId, await issueJsonBody(request)),
    }, 201);
    return privateIssueJson(await listRecordComments(
      database, userId, "promotions", promotionId, Number(new URL(request.url).searchParams.get("page") ?? 1),
    ));
  } catch (error) {
    if (error instanceof CommentNotFound) return issueApiError(404, "NOT_FOUND", "Záznam nebyl nalezen.");
    if (error instanceof CommentForbidden) return issueApiError(403, "FORBIDDEN", "K této operaci nemáte oprávnění.");
    if (error instanceof CommentInputError || error instanceof IssueInputError) {
      return issueApiError(400, "VALIDATION_FAILED", "Komentář musí obsahovat 10–2000 znaků; požadavek musí být platný JSON.");
    }
    return issueApiError(500, "INTERNAL_ERROR", "Požadavek se nepodařilo zpracovat.");
  }
}

export const GET = (request: Request, context: Context) => handle(request, context, false);
export const POST = (request: Request, context: Context) => handle(request, context, true);
