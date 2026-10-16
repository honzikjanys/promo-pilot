import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/lib/api-auth", () => ({
  currentUserId: async () => auth.userId,
  apiError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
}));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/promotion-export-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/promotion-export-service")>(),
  listAgencyExportData: vi.fn(),
  generateAgencyExport: vi.fn(),
  getAgencyExportBatch: vi.fn(),
  downloadAgencyExport: vi.fn(),
  confirmAgencyExportUpload: vi.fn(),
}));

import * as service from "@/lib/promotion-export-service";
import * as exportsRoute from "@/app/api/v1/agency/exports/route";
import * as batchRoute from "@/app/api/v1/agency/exports/[batchId]/route";
import * as downloadRoute from "@/app/api/v1/agency/exports/[batchId]/download/route";
import * as confirmRoute from "@/app/api/v1/agency/exports/[batchId]/confirm-upload/route";

const batchId = "40000000-0000-4000-8000-000000000001";
const context = { params: Promise.resolve({ batchId }) };
const request = (body?: unknown) => new Request("http://localhost/api/v1/agency/exports", {
  method: "POST", headers: { "Content-Type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

beforeEach(() => {
  vi.resetAllMocks();
  auth.userId = null;
});

describe("export HTTP session and method contract", () => {
  it.each([
    ["list", () => exportsRoute.GET(request())],
    ["generate", () => exportsRoute.POST(request())],
    ["read", () => batchRoute.GET(request(), context)],
    ["download", () => downloadRoute.POST(request(), context)],
    ["confirm", () => confirmRoute.POST(request(), context)],
  ] as const)("requires a session before %s accesses data", async (_name, invoke) => {
    expect((await invoke()).status).toBe(401);
    for (const method of [service.listAgencyExportData, service.generateAgencyExport, service.getAgencyExportBatch,
      service.downloadAgencyExport, service.confirmAgencyExportUpload]) expect(method).not.toHaveBeenCalled();
  });

  it("keeps GET read-only and reserves downloads and confirmation for POST", async () => {
    expect(downloadRoute).not.toHaveProperty("GET");
    expect(confirmRoute).not.toHaveProperty("GET");
    auth.userId = "coordinator-session";
    vi.mocked(service.listAgencyExportData).mockResolvedValue({ profiles: [], batches: [], page: 1, hasMore: false });
    const response = await exportsRoute.GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(service.listAgencyExportData).toHaveBeenCalledWith({}, auth.userId, { page: 1, pageSize: 20 });
    expect(service.downloadAgencyExport).not.toHaveBeenCalled();
    expect(service.confirmAgencyExportUpload).not.toHaveBeenCalled();
  });

  it("returns private original bytes with hash and passes the session actor to download", async () => {
    auth.userId = "coordinator-session";
    const bytes = Buffer.from("synthetic immutable artifact");
    vi.mocked(service.downloadAgencyExport).mockResolvedValue({ bytes, filename: "canonical.xlsx", mimeType: service.exportArtifactMimeType, sha256: "a".repeat(64) });
    const response = await downloadRoute.POST(request(), context);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("X-Content-SHA256")).toBe("a".repeat(64));
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="canonical.xlsx"');
    expect(service.downloadAgencyExport).toHaveBeenCalledWith({}, auth.userId, batchId);
    expect(service.confirmAgencyExportUpload).not.toHaveBeenCalled();
  });

  it("maps unavailable artifacts and stale confirmation to 404/409", async () => {
    auth.userId = "coordinator-session";
    vi.mocked(service.downloadAgencyExport).mockRejectedValue(new service.ExportNotFoundError());
    expect((await downloadRoute.POST(request(), context)).status).toBe(404);
    vi.mocked(service.confirmAgencyExportUpload).mockRejectedValue(new service.ExportConflictError("UPLOAD_CONFIRMED"));
    const response = await confirmRoute.POST(request({ expectedStatus: "DOWNLOADED", reference: "Replay" }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { currentStatus: "UPLOAD_CONFIRMED" } });
    expect(service.confirmAgencyExportUpload).toHaveBeenCalledWith({}, auth.userId, batchId, { expectedStatus: "DOWNLOADED", reference: "Replay" });
  });

  it("rejects malformed identifiers, pagination and payloads without calling services", async () => {
    auth.userId = "coordinator-session";
    expect((await batchRoute.GET(request(), { params: Promise.resolve({ batchId: "invalid" }) })).status).toBe(404);
    expect((await exportsRoute.GET(new Request("http://localhost/api/v1/agency/exports?pageSize=100000"))).status).toBe(400);
    expect((await exportsRoute.POST(request({ actorId: "forged", profileKey: "PROMOPILOT_CANONICAL" }))).status).toBe(400);
    expect((await confirmRoute.POST(request({ expectedStatus: "GENERATED" }), context)).status).toBe(400);
    expect(service.generateAgencyExport).not.toHaveBeenCalled();
    expect(service.confirmAgencyExportUpload).not.toHaveBeenCalled();
  });
});