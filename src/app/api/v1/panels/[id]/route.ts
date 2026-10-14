import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  StorePanelAccessError,
  StorePanelConflictError,
  StorePanelForbiddenError,
  StorePanelNotFoundError,
  StorePanelValidationError,
  updateStorePanel,
  updateStorePanelSchema,
} from "@/lib/store-panel-service";

export async function PATCH(request: Request, context: RouteContext<"/api/v1/panels/[id]">) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Panel nebyl nalezen.");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = updateStorePanelSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte revizi a změny panelu.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  const headerRevision = parseIfMatch(request.headers.get("if-match"));
  if (headerRevision === null || (parsed.data.expectedRevision !== undefined
    && headerRevision !== undefined && headerRevision !== parsed.data.expectedRevision)) {
    return apiError(400, "VALIDATION_FAILED", "If-Match musí obsahovat očekávané číslo revize.");
  }
  const expectedRevision = parsed.data.expectedRevision ?? headerRevision;
  if (expectedRevision === undefined) {
    return apiError(400, "VALIDATION_FAILED", "Očekávanou revizi pošlete v If-Match nebo expectedRevision.");
  }

  try {
    const panel = await updateStorePanel(database, userId, id, { ...parsed.data, expectedRevision });
    return NextResponse.json({ panel });
  } catch (error) {
    if (error instanceof StorePanelAccessError || error instanceof StorePanelNotFoundError) {
      return apiError(404, "NOT_FOUND", "Panel nebyl nalezen.");
    }
    if (error instanceof StorePanelForbiddenError) {
      return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění měnit panely.");
    }
    if (error instanceof StorePanelValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (error instanceof StorePanelConflictError) return apiError(409, "REVISION_CONFLICT", "Panel byl mezitím změněn. Načtěte aktuální revizi.");
    if (isUniqueViolation(error)) return apiError(409, "PANEL_NAME_CONFLICT", "Panel s tímto názvem už existuje.");
    throw error;
  }
}

function parseIfMatch(value: string | null): number | undefined | null {
  if (value === null) return undefined;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim());
  if (!match) return null;
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}