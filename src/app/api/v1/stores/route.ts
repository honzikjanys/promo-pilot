import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  ChainAccessError,
  createStore,
  listStores,
  storeInputSchema,
  WorkspaceAccessError,
  WorkspaceForbiddenError,
} from "@/lib/reference-data-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const workspaceId = z.uuid().safeParse(new URL(request.url).searchParams.get("workspaceId"));
  if (!workspaceId.success) {
    return apiError(400, "VALIDATION_FAILED", "Vyberte platný pracovní prostor.");
  }
  try {
    return NextResponse.json({ stores: await listStores(database, userId, workspaceId.data) });
  } catch (error) {
    if (error instanceof WorkspaceAccessError) {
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
  const parsed = storeInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte zadané údaje.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    return NextResponse.json({ store: await createStore(database, userId, parsed.data) }, { status: 201 });
  } catch (error) {
    if (error instanceof WorkspaceAccessError || error instanceof ChainAccessError) {
      return apiError(404, "NOT_FOUND", "Řetězec nebo pracovní prostor nebyl nalezen.");
    }
    if (error instanceof WorkspaceForbiddenError) {
      return apiError(403, "FORBIDDEN", "V tomto pracovním prostoru nemáte oprávnění měnit číselník.");
    }
    if (isUniqueViolation(error)) {
      return apiError(409, "STORE_CODE_CONFLICT", "Kód prodejny už v tomto řetězci existuje.");
    }
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}