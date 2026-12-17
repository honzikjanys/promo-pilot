import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/lib/api-auth", () => ({
  currentUserId: async () => auth.userId,
}));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/issue-service", async (original) => ({
  ...await original<typeof import("@/lib/issue-service")>(),
  getReasonCatalog: vi.fn(),
  createCurrentIssue: vi.fn(),
  commandIssue: vi.fn(),
  getIssueTimeline: vi.fn(),
  listIssueCandidates: vi.fn(),
  listAgencyIssues: vi.fn(),
}));
import * as service from "@/lib/issue-service";
import * as catalogRoute from "@/app/api/v1/reason-catalog/route";
import * as promotionIssuesRoute from "@/app/api/v1/promotions/[id]/issues/route";
import * as issueRoute from "@/app/api/v1/issues/[issueId]/route";
import * as agencyIssuesRoute from "@/app/api/v1/agency/issues/route";

const promotionId = "40000000-0000-4000-8000-000000000001";
const issueId = "40000000-0000-4000-8000-000000000002";
const context = { params: Promise.resolve({ issueId }) };

beforeEach(() => {
  vi.resetAllMocks();
  auth.userId = null;
});

describe("issue HTTP routes", () => {
  it("authenticates and privately paginates the coordinator list with standard errors", async () => {
    const request = (query = "") => new Request(`http://localhost/api/v1/agency/issues${query}`);
    const unauth = await agencyIssuesRoute.GET(request());
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("Cache-Control")).toBe("private, no-store");
    auth.userId = "agency-user";
    vi.mocked(service.listAgencyIssues).mockResolvedValue({ issues: [], page: 2, hasMore: true });
    const ok = await agencyIssuesRoute.GET(request("?page=2"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.listAgencyIssues).toHaveBeenCalledWith({}, "agency-user", 2);
    expect((await agencyIssuesRoute.GET(request("?page=1001"))).status).toBe(400);
    vi.mocked(service.listAgencyIssues).mockRejectedValue(new service.IssueForbidden());
    const denied = await agencyIssuesRoute.GET(request());
    expect(denied.status).toBe(403);
    expect(denied.headers.get("Cache-Control")).toBe("private, no-store");
    vi.mocked(service.listAgencyIssues).mockRejectedValue(new Error("private detail"));
    const failed = await agencyIssuesRoute.GET(request());
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("private detail");
  });
  it("paginates authorized candidates through a private no-store GET", async () => {
    auth.userId = "client-user";
    vi.mocked(service.listIssueCandidates).mockResolvedValue({ candidates: [], page: 2, hasMore: true });
    const response = await promotionIssuesRoute.GET(new Request(
      `http://localhost/api/v1/promotions/${promotionId}/issues?resource=candidates&page=2`,
    ), { params: Promise.resolve({ id: promotionId }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ candidates: [], page: 2, hasMore: true });
    expect(service.listIssueCandidates).toHaveBeenCalledWith({}, "client-user", promotionId, 2);
    const invalid = await promotionIssuesRoute.GET(new Request(
      `http://localhost/api/v1/promotions/${promotionId}/issues?resource=candidates&page=0`,
    ), { params: Promise.resolve({ id: promotionId }) });
    expect(invalid.status).toBe(400);
    vi.mocked(service.listIssueCandidates).mockRejectedValue(new service.IssueNotFound());
    const denied = await promotionIssuesRoute.GET(new Request(
      `http://localhost/api/v1/promotions/${promotionId}/issues?resource=candidates&page=2`,
    ), { params: Promise.resolve({ id: promotionId }) });
    expect(denied.status).toBe(404);
  });
  it("requires authentication and marks catalog reads private", async () => {
    expect((await catalogRoute.GET()).status).toBe(401);
    auth.userId = "client-user";
    vi.mocked(service.getReasonCatalog).mockResolvedValue(null);
    const response = await catalogRoute.GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ catalog: null });
  });

  it("validates JSON input and passes only the server-authenticated actor and observation command", async () => {
    auth.userId = "client-user";
    const url = `http://localhost/api/v1/promotions/${promotionId}/issues`;
    const invalidJson = await promotionIssuesRoute.POST(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    }), { params: Promise.resolve({ id: promotionId }) });
    expect(invalidJson.status).toBe(400);
    expect(service.createCurrentIssue).not.toHaveBeenCalled();

    vi.mocked(service.createCurrentIssue).mockResolvedValue({
      issueId, status: "OPEN", version: 1,
    } as Awaited<ReturnType<typeof service.createIssue>>);
    const response = await promotionIssuesRoute.POST(new Request(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ observationId: issueId }),
    }), { params: Promise.resolve({ id: promotionId }) });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.createCurrentIssue).toHaveBeenCalledWith({}, "client-user", promotionId, { observationId: issueId });
  });

  it("passes explicit expectedVersion to the service and maps stale writes privately", async () => {
    auth.userId = "agency-user";
    vi.mocked(service.commandIssue).mockRejectedValue(new service.IssueConflict("stale"));
    const response = await issueRoute.PATCH(new Request(`http://localhost/api/v1/issues/${issueId}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: 4, command: { type: "transition", status: "RESOLVED" } }),
    }), context);
    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).not.toContain("stale");
    expect(service.commandIssue).toHaveBeenCalledWith(
      {}, "agency-user", issueId, 4, { type: "transition", status: "RESOLVED" },
    );
    expect(issueRoute).not.toHaveProperty("DELETE");
  });

  it("passes comment commands through the existing private PATCH and rejects extra envelope fields", async () => {
    auth.userId = "client-user";
    vi.mocked(service.commandIssue).mockResolvedValue({ issueId, version: 2 } as Awaited<ReturnType<typeof service.commandIssue>>);
    const body = { expectedVersion: 1, command: { type: "comment", text: "Veřejný komentář." } };
    const patch = (value: unknown) => issueRoute.PATCH(new Request(`http://localhost/api/v1/issues/${issueId}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    }), context);
    const ok = await patch(body);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.commandIssue).toHaveBeenCalledWith({}, "client-user", issueId, 1, body.command);
    expect((await patch({ ...body, visibility: "AGENCY_INTERNAL" })).status).toBe(400);
  });

  it("maps duplicate issue creation to a stable private HTTP 409", async () => {
    auth.userId = "client-user";
    vi.mocked(service.createCurrentIssue).mockRejectedValue(new service.IssueConflict("internal duplicate detail"));
    const response = await promotionIssuesRoute.POST(new Request(
      `http://localhost/api/v1/promotions/${promotionId}/issues`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ observationId: issueId }),
      },
    ), { params: Promise.resolve({ id: promotionId }) });
    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      error: { code: "ISSUE_CONFLICT", message: "Záznam se změnil nebo příkaz není povolen." },
    });
  });
});
