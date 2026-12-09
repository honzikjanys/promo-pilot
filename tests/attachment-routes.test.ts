import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ user: null as string | null }));
vi.mock("@/lib/api-auth", () => ({ currentUserId: async () => auth.user }));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/attachment-service", async (original) => ({
  ...await original<typeof import("@/lib/attachment-service")>(),
  listAttachments: vi.fn(), uploadAttachment: vi.fn(), removeAttachment: vi.fn(), downloadAttachment: vi.fn(),
}));
import * as service from "@/lib/attachment-service";
import * as clientList from "@/app/api/v1/promotions/[id]/revisions/[revisionId]/attachments/route";
import * as clientRemove from "@/app/api/v1/promotions/[id]/revisions/[revisionId]/attachments/[attachmentId]/route";
import * as clientDownload from "@/app/api/v1/attachments/[attachmentId]/route";
import * as agencyList from "@/app/api/v1/agency/promotions/[id]/revisions/[revisionId]/attachments/route";
import * as agencyDownload from "@/app/api/v1/agency/attachments/[attachmentId]/route";

const id = "40000000-0000-4000-8000-000000000001";
const revisionId = "40000000-0000-4000-8000-000000000002";
const attachmentId = "40000000-0000-4000-8000-000000000003";
const context = { params: Promise.resolve({ id, revisionId, attachmentId }) };
const url = "https://example.test/attachments";
const upload = (origin = "https://example.test") => new Request(url, { method: "POST",
  headers: { "content-type": "image/png", "x-filename": "test.png", origin }, body: new Uint8Array([1, 2]) });

beforeEach(() => { vi.resetAllMocks(); auth.user = null; });

describe("private attachment HTTP contract", () => {
  it("authenticates before read or mutation and never caches errors", async () => {
    for (const response of [
      await clientList.GET(new Request(url), context),
      await clientList.POST(upload(), context),
      await clientRemove.DELETE(new Request(url, { method: "DELETE" }), context),
      await clientDownload.GET(new Request(url), context),
      await agencyList.GET(new Request(url), context),
      await agencyDownload.GET(new Request(url), context),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(service.uploadAttachment).not.toHaveBeenCalled();
  });
  it("routes agency reads separately and returns non-disclosing failures", async () => {
    auth.user = "actor";
    vi.mocked(service.listAttachments).mockResolvedValue([]);
    expect((await agencyList.GET(new Request(url), context)).status).toBe(200);
    expect(service.listAttachments).toHaveBeenCalledWith({}, "actor", id, revisionId, true);
    vi.mocked(service.downloadAttachment).mockRejectedValue(new service.AttachmentNotFound());
    const response = await agencyDownload.GET(new Request(url), context);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(service.downloadAttachment).toHaveBeenCalledWith({}, "actor", attachmentId, true);
    expect(agencyList).not.toHaveProperty("POST");
  });
  it("rejects cross-origin writes, maps conflicts and preserves safe download headers", async () => {
    auth.user = "actor";
    expect((await clientList.POST(upload("https://other.test"), context)).status).toBe(400);
    expect(service.uploadAttachment).not.toHaveBeenCalled();
    vi.mocked(service.uploadAttachment).mockRejectedValue(new service.AttachmentConflict("Limit"));
    expect((await clientList.POST(upload(), context)).status).toBe(409);
    vi.mocked(service.downloadAttachment).mockResolvedValue({
      id: attachmentId, filename: "test.png", mimeType: "image/png", byteSize: 2,
      bytes: Buffer.from([1, 2]), sha256: "a".repeat(64), createdAt: new Date(0),
    });
    const response = await clientDownload.GET(new Request(url), context);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="test.png"');
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
