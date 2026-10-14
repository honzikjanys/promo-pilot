import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  createStorePanel,
  createStorePanelSchema,
  StorePanelAccessError,
  StorePanelForbiddenError,
  StorePanelValidationError,
  listStorePanels,
  storePanelListQuerySchema,
} from "@/lib/store-panel-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const params = new URL(request.url).searchParams;
  const workspaceId = z.uuid().safeParse(params.get("workspaceId"));
  if (!workspaceId.success) return apiError(400, "VALIDATION_FAILED", "Vyberte platný pracovní prostor.");
  const paging = storePanelListQuerySchema.safeParse({
    page: params.get("page") ?? undefined,
    pageSize: params.get("pageSize") ?? undefined,
  });
  if (!paging.success) return apiError(400, "VALIDATION_FAILED", "Číslo stránky musí být kladné a pageSize v rozsahu 1 až 100.");
  try {
    return NextResponse.json(await listStorePanels(database, userId, workspaceId.data, paging.data));
  } catch (error) {
    if (error instanceof StorePanelAccessError) {
      return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    }
    throw error;
  }
}

export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = createStorePanelSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte název a seznam prodejen.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    return NextResponse.json({ panel: await createStorePanel(database, userId, parsed.data) }, { status: 201 });
  } catch (error) {
    if (error instanceof StorePanelAccessError) return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    if (error instanceof StorePanelForbiddenError) {
      return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění měnit panely.");
    }
    if (error instanceof StorePanelValidationError) return apiError(400, "VALIDATION_FAILED", error.message);
    if (isUniqueViolation(error)) return apiError(409, "PANEL_NAME_CONFLICT", "Panel s tímto názvem už existuje.");
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}