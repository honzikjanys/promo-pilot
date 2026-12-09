import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ user: null as string | null }));
vi.mock("@/lib/api-auth", () => ({
  currentUserId: async () => auth.user,
  apiError: (status: number, code: string, message: string, fields?: Record<string, string[]>) =>
    Response.json({ error: { code, message, ...(fields ? { fields } : {}) } }, { status }),
}));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/membership-scope-service", async (original) => ({
  ...await original<typeof import("@/lib/membership-scope-service")>(),
  getMembershipScope: vi.fn(),
  setMembershipScope: vi.fn(),
}));
import * as service from "@/lib/membership-scope-service";
import * as route from "@/app/api/v1/workspaces/[workspaceId]/members/[memberUserId]/scope/route";

const workspaceId = "40000000-0000-4000-8000-000000000001";
const memberUserId = "40000000-0000-4000-8000-000000000002";
const chainId = "4A000000-0000-4000-8000-000000000003";
const canonicalChainId = chainId.toLowerCase();
const context = { params: Promise.resolve({ workspaceId, memberUserId }) };
const url = "https://example.test/api/v1/workspaces/member/scope";

beforeEach(() => {
  vi.resetAllMocks();
  auth.user = null;
});

describe("membership chain scope API", () => {
  it("authenticates reads and writes", async () => {
    const response = await route.GET(new Request(url), context);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await route.PUT(new Request(url, { method: "PUT", body: "{}" }), context)).status).toBe(401);
    expect(service.setMembershipScope).not.toHaveBeenCalled();
  });

  it("validates the scope payload and delegates exact membership identifiers", async () => {
    auth.user = "actor";
    const invalid = await route.PUT(new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeMode: "CHAINS", chainIds: [chainId, chainId] }),
    }), context);
    expect(invalid.status).toBe(400);
    expect(service.setMembershipScope).not.toHaveBeenCalled();

    vi.mocked(service.setMembershipScope).mockResolvedValue({
      workspaceId, memberUserId, scopeMode: "CHAINS", chainIds: [canonicalChainId],
    });
    const response = await route.PUT(new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeMode: "CHAINS", chainIds: [chainId] }),
    }), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(service.setMembershipScope).toHaveBeenCalledWith({}, "actor", workspaceId, memberUserId, {
      scopeMode: "CHAINS", chainIds: [canonicalChainId],
    });
  });

  it("maps missing members and permission failures to safe API errors", async () => {
    auth.user = "actor";
    vi.mocked(service.getMembershipScope).mockRejectedValue(new service.MembershipScopeNotFound());
    expect((await route.GET(new Request(url), context)).status).toBe(404);
    vi.mocked(service.setMembershipScope).mockRejectedValue(new service.MembershipScopeForbidden());
    const response = await route.PUT(new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeMode: "WORKSPACE", chainIds: [] }),
    }), context);
    expect(response.status).toBe(403);
  });
});
