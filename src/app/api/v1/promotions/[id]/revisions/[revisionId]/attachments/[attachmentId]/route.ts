import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { removeAttachment } from "@/lib/attachment-service";
import { attachmentError, attachmentHttpError, attachmentJson, checkOrigin, validId } from "@/lib/attachment-http";

export async function DELETE(request: Request, context: { params: Promise<{ id: string; revisionId: string; attachmentId: string }> }) {
  try {
    const user = await currentUserId();
    if (!user) return attachmentError(401, "Přihlášení vypršelo.");
    checkOrigin(request);
    const { id, revisionId, attachmentId } = await context.params;
    if (![id, revisionId, attachmentId].every(validId)) return attachmentError(404, "Příloha nebyla nalezena.");
    await removeAttachment(database, user, id, revisionId, attachmentId);
    return attachmentJson({ removed: true });
  } catch (error) { return attachmentHttpError(error); }
}
