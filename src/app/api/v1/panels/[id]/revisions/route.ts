import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  listStorePanelRevisions,
  StorePanelAccessError,
  StorePanelNotFoundError,
  storePanelRevisionQuerySchema,
} from "@/lib/store-panel-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) return apiError(404, "NOT_FOUND", "Panel nebyl nalezen.");

  const params = new URL(request.url).searchParams;
  const paging = storePanelRevisionQuerySchema.safeParse({
    beforeRevision: params.get("beforeRevision"),
    limit: params.get("limit") ?? undefined,
  });
  if (!paging.success) {
    return apiError(400, "VALIDATION_FAILED", "Uveďte kladné beforeRevision a limit v rozsahu 1 až 20.");
  }

  try {
    return NextResponse.json(await listStorePanelRevisions(
      database,
      userId,
      id,
      paging.data.beforeRevision,
      paging.data.limit,
    ));
  } catch (error) {
    if (error instanceof StorePanelAccessError || error instanceof StorePanelNotFoundError) {
      return apiError(404, "NOT_FOUND", "Panel nebyl nalezen.");
    }
    throw error;
  }
}