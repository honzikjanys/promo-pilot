import { z } from "zod";
import { IssueConflict, IssueForbidden, IssueInputError, IssueNotFound } from "@/lib/issue-service";

export const privateIssueJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

export const issueApiError = (status: number, code: string, message: string) =>
  privateIssueJson({ error: { code, message } }, status);

export async function issueJsonBody(request: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    throw new IssueInputError("Očekáván JSON.");
  }
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > 65536)) {
    throw new IssueInputError("Požadavek překračuje limit.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new IssueInputError("Chybí tělo požadavku.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) {
        await reader.cancel();
        throw new IssueInputError("Požadavek překračuje limit.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new IssueInputError("Neplatný JSON."); }
}

export function issueHttpError(error: unknown): Response {
  if (error instanceof IssueForbidden) return issueApiError(403, "FORBIDDEN", "K této operaci nemáte oprávnění.");
  if (error instanceof IssueNotFound) return issueApiError(404, "NOT_FOUND", "Záznam nebyl nalezen.");
  if (error instanceof IssueConflict) return issueApiError(409, "ISSUE_CONFLICT", "Záznam se změnil nebo příkaz není povolen.");
  if (error instanceof IssueInputError) return issueApiError(400, "VALIDATION_FAILED", error.message);
  return issueApiError(500, "INTERNAL_ERROR", "Požadavek se nepodařilo zpracovat.");
}

export const uuidSchema = z.uuid();
