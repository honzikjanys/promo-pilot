import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/db-types";
import { commentFixture } from "./comment-fixture";

const state = vi.hoisted(() => ({ userId: null as string | null, db: null as Database | null, fail: false }));
vi.mock("@/lib/api-auth", () => ({ currentUserId: async () => state.userId }));
vi.mock("@/lib/db", () => ({ database: {
  connect: async () => {
    if (state.fail) throw new Error("sensitive database failure");
    return state.db!.connect();
  },
} }));
import * as promotions from "@/app/api/v1/promotions/[promotionId]/comments/route";
import * as stores from "@/app/api/v1/stores/[storeId]/comments/route";

let f: Awaited<ReturnType<typeof commentFixture>>;
beforeAll(async () => { f = await commentFixture(); state.db = f.db; });
afterAll(async () => { await f?.engine.close(); });
beforeEach(() => { state.userId = null; state.fail = false; });

describe("authenticated record comment HTTP with synthetic PGlite data", () => {
  const request = (method = "GET", body?: unknown, page = "") => new Request(`http://localhost/comments${page}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
  const assertPrivate = (response: Response) => expect(response.headers.get("cache-control")).toBe("private, no-store");

  it("authenticates both GET/POST routes and exposes no mutation verbs", async () => {
    const contexts = [
      [promotions, { params: Promise.resolve({ promotionId: f.single.id }) }],
      [stores, { params: Promise.resolve({ storeId: f.store.id }) }],
    ] as const;
    for (const [route, context] of contexts) {
      // Route contexts deliberately differ; invoke the corresponding target below.
      expect(route).not.toHaveProperty("PATCH");
      expect(route).not.toHaveProperty("DELETE");
      const get = route === promotions
        ? await promotions.GET(request(), context as Parameters<typeof promotions.GET>[1])
        : await stores.GET(request(), context as Parameters<typeof stores.GET>[1]);
      expect(get.status).toBe(401); assertPrivate(get);
    }
    const post = await stores.POST(request("POST", { text: "Dlouhý komentář." }), { params: Promise.resolve({ storeId: f.store.id }) });
    expect(post.status).toBe(401); assertPrivate(post);
  });

  it("posts both visibility classes and never serializes hidden IDs/body/sequence to clients", async () => {
    for (const target of ["promotions", "stores"] as const) {
      const get = (page = "") => target === "promotions"
        ? promotions.GET(request("GET", undefined, page), { params: Promise.resolve({ promotionId: f.single.id }) })
        : stores.GET(request("GET", undefined, page), { params: Promise.resolve({ storeId: f.store.id }) });
      const post = (body: unknown) => target === "promotions"
        ? promotions.POST(request("POST", body), { params: Promise.resolve({ promotionId: f.single.id }) })
        : stores.POST(request("POST", body), { params: Promise.resolve({ storeId: f.store.id }) });
      state.userId = f.coordinator;
      const hidden = await post({ text: "Neveřejný obsah agentury.", visibility: "AGENCY_INTERNAL" });
      expect(hidden.status).toBe(201); assertPrivate(hidden);
      const hiddenId = (await hidden.json()).comment.id;
      state.userId = f.requester;
      const created = await post({ text: " \nVeřejný komentář klienta.  " });
      expect(created.status).toBe(201); assertPrivate(created);
      expect((await created.json()).comment.text).toBe("Veřejný komentář klienta.");
      const response = await get();
      expect(response.status).toBe(200); assertPrivate(response);
      const body = await response.json();
      expect(body.comments).toHaveLength(1);
      expect(JSON.stringify(body)).not.toContain(hiddenId);
      expect(JSON.stringify(body)).not.toContain("Neveřejný");
      expect(body.comments[0]).not.toHaveProperty("sequence");
      expect(body).not.toHaveProperty("total");
      expect(body.canUseInternal).toBe(false);
      state.userId = f.coordinator;
      expect((await (await get()).json()).comments).toHaveLength(2);
      state.userId = f.foreignUser;
      expect((await get()).status).toBe(404);
      expect((await post({ text: "Cizí klient nesmí zapsat." })).status).toBe(404);
    }
  });

  it("rejects reader/internal-client writes and out-of-scope targets without disclosing content", async () => {
    const context = { params: Promise.resolve({ storeId: f.store.id }) };
    state.userId = f.reader;
    const reader = await stores.POST(request("POST", { text: "Čtenář nezapisuje." }), context);
    expect(reader.status).toBe(403); assertPrivate(reader);
    state.userId = f.requester;
    expect((await stores.POST(request("POST", { text: "Interní podvržený komentář.", visibility: "AGENCY_INTERNAL" }), context)).status).toBe(403);
    state.userId = f.scoped;
    const denied = await promotions.GET(request(), { params: Promise.resolve({ promotionId: f.mixed.id }) });
    const missing = await promotions.GET(request(), { params: Promise.resolve({ promotionId: "00000000-0000-4000-8000-000000000000" }) });
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(await missing.json());
    state.userId = f.agencyAdmin;
    expect((await stores.GET(request(), context)).status).toBe(404);
  });

  it("validates malformed/oversize JSON, text, page and suppresses unexpected error details", async () => {
    state.userId = f.requester;
    const context = { params: Promise.resolve({ storeId: f.store.id }) };
    for (const body of [{ text: "short" }, { text: "a".repeat(2001) }, { text: "Valid comment", actorId: f.coordinator }]) {
      const response = await stores.POST(request("POST", body), context);
      expect(response.status).toBe(400); assertPrivate(response);
    }
    for (const request of [
      new Request("http://localhost", { method: "POST", body: "{" , headers: { "content-type": "application/json" } }),
      new Request("http://localhost", { method: "POST", body: "{}" }),
      new Request("http://localhost", { method: "POST", body: "x".repeat(65537), headers: { "content-type": "application/json" } }),
    ]) expect((await stores.POST(request, context)).status).toBe(400);
    for (const page of ["0", "NaN", "1.5", "10001"]) expect((await stores.GET(request("GET", undefined, `?page=${page}`), context)).status).toBe(400);
    state.fail = true;
    const failed = await stores.GET(request(), context);
    expect(failed.status).toBe(500); assertPrivate(failed);
    expect(await failed.text()).not.toContain("sensitive");
  });
});
