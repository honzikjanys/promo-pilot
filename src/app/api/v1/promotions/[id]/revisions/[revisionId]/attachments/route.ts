import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { AttachmentInvalid, listAttachments, uploadAttachment } from "@/lib/attachment-service";
import { attachmentError, attachmentHttpError, attachmentJson, boundedAttachmentBody, checkOrigin, validId } from "@/lib/attachment-http";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string; revisionId: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    const user = await currentUserId();
    if (!user) return attachmentError(401, "Přihlášení vypršelo.");
    const { id, revisionId } = await context.params;
    if (!validId(id) || !validId(revisionId)) return attachmentError(404, "Revize nebyla nalezena.");
    return attachmentJson({ attachments: await listAttachments(database, user, id, revisionId) });
  } catch (error) { return attachmentHttpError(error); }
}

export async function POST(request: Request, context: Context) {
  try {
    const user = await currentUserId();
    if (!user) return attachmentError(401, "Přihlášení vypršelo.");
    checkOrigin(request);
    const { id, revisionId } = await context.params;
    if (!validId(id) || !validId(revisionId)) return attachmentError(404, "Revize nebyla nalezena.");
    const header = request.headers.get("x-filename");
    if (!header || header.length > 2000) throw new AttachmentInvalid("Chybí název souboru.");
    let filename: string;
    try { filename = decodeURIComponent(header); } catch { throw new AttachmentInvalid("Neplatný název souboru."); }
    const bytes = await boundedAttachmentBody(request);
    return attachmentJson({ attachment: await uploadAttachment(database, user, id, revisionId, filename, request.headers.get("content-type") ?? "", bytes) }, 201);
  } catch (error) { return attachmentHttpError(error); }
}
