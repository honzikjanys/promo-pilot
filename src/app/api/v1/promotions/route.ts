import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  createPromotion,
  listPromotions,
  promotionInputSchema,
  PromotionValidationError,
  WorkspaceAccessError,
} from "@/lib/promotion-service";

export async function GET(request: Request) {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const workspaceId = new URL(request.url).searchParams.get("workspaceId");
  const parsedWorkspaceId = z.uuid().safeParse(workspaceId);
  if (!parsedWorkspaceId.success) {
    return apiError(400, "VALIDATION_FAILED", "Vyberte platný pracovní prostor.");
  }
  try {
    return NextResponse.json({
      promotions: await listPromotions(database, userId, parsedWorkspaceId.data),
    });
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
  const parsed = promotionInputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "VALIDATION_FAILED", "Zkontrolujte zadané údaje.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    const promotion = await createPromotion(database, userId, parsed.data);
    return NextResponse.json({ promotion }, { status: 201 });
  } catch (error) {
    if (error instanceof PromotionValidationError) {
      return apiError(400, "VALIDATION_FAILED", error.message);
    }
    if (error instanceof WorkspaceAccessError) {
      return apiError(404, "NOT_FOUND", "Pracovní prostor nebyl nalezen.");
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      return apiError(409, "PROMOTION_CODE_CONFLICT", "Kód už v tomto prostoru existuje.");
    }
    throw error;
  }
}