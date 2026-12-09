import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { listAttachments } from "@/lib/attachment-service";
import { attachmentError, attachmentHttpError, attachmentJson, validId } from "@/lib/attachment-http";

export async function GET(_request: Request, context: { params: Promise<{ id: string; revisionId: string }> }) {
  try {
    const user = await currentUserId();
    if (!user) return attachmentError(401, "Přihlášení vypršelo.");
    const { id, revisionId } = await context.params;
    if (!validId(id) || !validId(revisionId)) return attachmentError(404, "Revize nebyla nalezena.");
    return attachmentJson({ attachments: await listAttachments(database, user, id, revisionId, true) });
  } catch (error) { return attachmentHttpError(error); }
}
