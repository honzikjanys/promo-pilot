import { z } from "zod";
import { apiError, currentUserId } from "@/lib/api-auth";
import { database } from "@/lib/db";
import {
  getMembershipScope,
  MembershipScopeForbidden,
  MembershipScopeInvalid,
  MembershipScopeNotFound,
  membershipScopeInputSchema,
  setMembershipScope,
} from "@/lib/membership-scope-service";

type Context = { params: Promise<{ workspaceId: string; memberUserId: string }> };
const privateHeaders = { "cache-control": "private, no-store" };

function validParams(params: { workspaceId: string; memberUserId: string }) {
  return z.uuid().safeParse(params.workspaceId).success && z.uuid().safeParse(params.memberUserId).success;
}

function privateError(status: number, code: string, message: string, fields?: Record<string, string[]>) {
  const response = apiError(status, code, message, fields);
  response.headers.set("cache-control", privateHeaders["cache-control"]);
  return response;
}

function scopeError(error: unknown) {
  if (error instanceof MembershipScopeNotFound) return privateError(404, "NOT_FOUND", "Členství nebylo nalezeno.");
  if (error instanceof MembershipScopeForbidden) return privateError(403, "FORBIDDEN", "Scope smí měnit pouze správce klienta.");
  if (error instanceof MembershipScopeInvalid) return privateError(400, "VALIDATION_FAILED", error.message);
  throw error;
}

export async function GET(_request: Request, context: Context) {
  const actorUserId = await currentUserId();
  if (!actorUserId) return privateError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const params = await context.params;
  if (!validParams(params)) return privateError(404, "NOT_FOUND", "Členství nebylo nalezeno.");
  try {
    return Response.json(
      { scope: await getMembershipScope(database, actorUserId, params.workspaceId, params.memberUserId) },
      { headers: privateHeaders },
    );
  } catch (error) {
    return scopeError(error);
  }
}

export async function PUT(request: Request, context: Context) {
  const actorUserId = await currentUserId();
  if (!actorUserId) return privateError(401, "UNAUTHENTICATED", "Přihlášení vypršelo.");
  const params = await context.params;
  if (!validParams(params)) return privateError(404, "NOT_FOUND", "Členství nebylo nalezeno.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return privateError(400, "VALIDATION_FAILED", "Požadavek nemá platný JSON formát.");
  }
  const parsed = membershipScopeInputSchema.safeParse(body);
  if (!parsed.success) {
    return privateError(400, "VALIDATION_FAILED", "Zkontrolujte režim scope a seznam řetězců.",
      parsed.error.flatten().fieldErrors as Record<string, string[]>);
  }
  try {
    return Response.json({
      scope: await setMembershipScope(database, actorUserId, params.workspaceId, params.memberUserId, parsed.data),
    }, { headers: privateHeaders });
  } catch (error) {
    return scopeError(error);
  }
}
