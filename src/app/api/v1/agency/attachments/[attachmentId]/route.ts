import { currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { downloadAttachment } from "@/lib/attachment-service";
import { attachmentError, attachmentHttpError, downloadResponse, validId } from "@/lib/attachment-http";

export const runtime = "nodejs";
export async function GET(_request: Request, context: { params: Promise<{ attachmentId: string }> }) {
  try {
    const user = await currentUserId();
    if (!user) return attachmentError(401, "Přihlášení vypršelo.");
    const { attachmentId } = await context.params;
    if (!validId(attachmentId)) return attachmentError(404, "Příloha nebyla nalezena.");
    return downloadResponse(await downloadAttachment(database, user, attachmentId, true));
  } catch (error) { return attachmentHttpError(error); }
}
