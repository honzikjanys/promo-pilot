import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const auth = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/lib/api-auth", () => ({
  currentUserId: async () => auth.userId,
  apiError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
}));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/status-import-service", async (original) => ({
  ...await original<typeof import("@/lib/status-import-service")>(),
  requireImportAssignment: vi.fn(), inspectStatusImport: vi.fn(), previewStatusImport: vi.fn(), commitStatusImport: vi.fn(),
  getStatusImport: vi.fn(), listImportWorkspaces: vi.fn(), listStatusImports: vi.fn(), listStatusObservations: vi.fn(),
}));
import * as service from "@/lib/status-import-service";
import * as importsRoute from "@/app/api/v1/agency/imports/route";
import * as batchRoute from "@/app/api/v1/agency/imports/[batchId]/route";
import * as commitRoute from "@/app/api/v1/agency/imports/[batchId]/commit/route";
const workspaceId = "40000000-0000-4000-8000-000000000001";
const batchId = "40000000-0000-4000-8000-000000000002";
const context = { params: Promise.resolve({ batchId }) };
const url = `http://localhost/api/v1/agency/imports?workspaceId=${workspaceId}`;
function upload(extra: Record<string, string> = {}) {
  const body = new FormData();
  body.set("file", new File(["promotion_code;status\n001;OK"], "status.csv"));
  body.set("action", "inspect"); body.set("format", "CSV");
  for (const [key, value] of Object.entries(extra)) body.set(key, value);
  return new Request(url, { method: "POST", body });
}
const command = { expectedVersion: 1, idempotencyKey: "40000000-0000-4000-8000-000000000003", mode: "ATOMIC" };
const commitRequest = (body: unknown = command) => new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
let jsonResponses: Response[];
const responseJson = Response.json.bind(Response);
beforeEach(() => {
  vi.resetAllMocks(); auth.userId = null;
  jsonResponses = [];
  vi.spyOn(Response, "json").mockImplementation((...args) => {
    const response = responseJson(...args);
    jsonResponses.push(response);
    return response;
  });
});
afterEach(() => {
  expect(jsonResponses.length).toBeGreaterThan(0);
  for (const response of jsonResponses) expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  vi.restoreAllMocks();
});

describe("status import HTTP contract", () => {
  it("keeps malformed JSON, missing batches and unexpected failures private", async () => {
    auth.userId = "coordinator";
    const malformed = new Request(url, { method: "POST", body: "{" });
    expect((await commitRoute.POST(malformed, context)).status).toBe(400);
    vi.mocked(service.getStatusImport).mockRejectedValue(new service.ImportNotFoundError());
    expect((await batchRoute.GET(new Request("http://localhost/import"), context)).status).toBe(404);
    vi.mocked(service.listImportWorkspaces).mockRejectedValue(new Error("private failure details"));
    const response = await importsRoute.GET(new Request("http://localhost/import"));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private failure details");
  });
  it("checks session before reading any upload or data", async () => {
    for (const response of [await importsRoute.GET(new Request(url)), await importsRoute.POST(upload()), await batchRoute.GET(new Request(url), context), await commitRoute.POST(commitRequest(), context)]) expect(response.status).toBe(401);
    expect(service.requireImportAssignment).not.toHaveBeenCalled();
    expect(service.previewStatusImport).not.toHaveBeenCalled();
    expect(commitRoute).not.toHaveProperty("GET");
    expect(batchRoute).not.toHaveProperty("POST");
  });
  it("authorizes selected workspace before parsing; passes actor and bounded private bytes to inspection", async () => {
    auth.userId = "coordinator";
    vi.mocked(service.inspectStatusImport).mockResolvedValue({ sheets: [], headers: ["promotion_code", "status"], rows: [["001", "OK"]], selection: { format: "CSV", delimiter: ";" } });
    const response = await importsRoute.POST(upload({ delimiter: ";" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.requireImportAssignment).toHaveBeenCalledWith({}, "coordinator", workspaceId);
    expect(service.inspectStatusImport).toHaveBeenCalledWith({}, "coordinator", workspaceId, expect.any(Buffer), expect.objectContaining({ format: "CSV", delimiter: ";" }));
    expect(service.previewStatusImport).not.toHaveBeenCalled();
    vi.mocked(service.requireImportAssignment).mockRejectedValue(new service.ImportForbiddenError("Nepřiřazený prostor."));
    expect((await importsRoute.POST(upload())).status).toBe(403);
  });
  it("rejects tenant overrides, partial modes, invalid IDs and oversized streaming multipart", async () => {
    auth.userId = "coordinator";
    expect((await importsRoute.POST(upload({ tenant_id: workspaceId }))).status).toBe(400);
    expect((await commitRoute.POST(commitRequest({ ...command, mode: "PARTIAL" }), context)).status).toBe(400);
    expect((await commitRoute.POST(commitRequest({ ...command, actorId: "forged" }), context)).status).toBe(400);
    expect((await batchRoute.GET(new Request(url), { params: Promise.resolve({ batchId: "bad" }) })).status).toBe(404);
    const oversized = new Request(url, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=test" }, body: new Uint8Array(5 * 1024 * 1024 + 256 * 1024 + 1) });
    expect((await importsRoute.POST(oversized)).status).toBe(400);
    expect(service.inspectStatusImport).not.toHaveBeenCalled();
    expect(service.commitStatusImport).not.toHaveBeenCalled();
  });
  it("passes commit version/key unchanged for retry and maps stale scope to 409", async () => {
    auth.userId = "coordinator";
    vi.mocked(service.commitStatusImport).mockResolvedValue({ id: batchId } as Awaited<ReturnType<typeof service.commitStatusImport>>);
    expect((await commitRoute.POST(commitRequest(), context)).status).toBe(200);
    expect((await commitRoute.POST(commitRequest(), context)).status).toBe(200);
    expect(service.commitStatusImport).toHaveBeenCalledWith({}, "coordinator", batchId, command);
    vi.mocked(service.commitStatusImport).mockRejectedValue(new service.ImportConflictError("Rozsah se změnil."));
    expect((await commitRoute.POST(commitRequest(), context)).status).toBe(409);
  });
  it("keeps workspace-scoped history paginated and private", async () => {
    auth.userId = "coordinator";
    vi.mocked(service.listStatusImports).mockResolvedValue({ batches: [], page: 1, hasMore: false });
    vi.mocked(service.listStatusObservations).mockResolvedValue({ observations: [], page: 2, hasMore: false });
    const response = await importsRoute.GET(new Request(`${url}&observationPage=2&history=true`));
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.listStatusObservations).toHaveBeenCalledWith({}, "coordinator", workspaceId, 2, true);
  });
});