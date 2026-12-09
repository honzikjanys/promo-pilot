import { z } from "zod";
import { attachmentLimits, AttachmentConflict, AttachmentInvalid, AttachmentNotFound } from "@/lib/attachment-service";

export const attachmentJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
export const attachmentError = (status: number, message: string) => attachmentJson({
  error: {
    code: status === 401 ? "UNAUTHENTICATED" : status === 404 ? "NOT_FOUND"
      : status === 409 ? "ATTACHMENT_LIMIT" : status === 400 ? "VALIDATION_FAILED" : "INTERNAL_ERROR",
    message,
  },
}, status);
export function attachmentHttpError(error: unknown) {
  if (error instanceof AttachmentNotFound) return attachmentError(404, "Příloha nebo revize nebyla nalezena.");
  if (error instanceof AttachmentInvalid) return attachmentError(400, error.message);
  if (error instanceof AttachmentConflict) return attachmentError(409, error.message);
  return attachmentError(500, "Přílohy se nepodařilo zpracovat.");
}
export const validId = (id: string) => z.uuid().safeParse(id).success;

export function checkOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) throw new AttachmentInvalid("Neplatný původ požadavku.");
}

export async function boundedAttachmentBody(request: Request) {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > attachmentLimits.bytes)) throw new AttachmentInvalid("Soubor musí mít nejvýše 5 MiB.");
  const reader = request.body?.getReader();
  if (!reader) throw new AttachmentInvalid("Chybí soubor.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > attachmentLimits.bytes) {
        await reader.cancel();
        throw new AttachmentInvalid("Soubor musí mít nejvýše 5 MiB.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}

export function downloadResponse(file: { bytes: Buffer; filename: string; mimeType: string; sha256: string }) {
  return new Response(new Uint8Array(file.bytes), { headers: {
    "Content-Type": file.mimeType,
    "Content-Length": String(file.bytes.length),
    "Content-Disposition": `attachment; filename="${file.filename}"`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "X-Content-SHA256": file.sha256,
  } });
}
