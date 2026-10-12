import { NextResponse } from "next/server";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import { listWorkspaces } from "@/lib/promotion-service";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return apiError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  return NextResponse.json({ workspaces: await listWorkspaces(database, userId) });
}