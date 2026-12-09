import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { IssuePanel, issueWrites, getCandidatePage, type IssueInitialData } from "@/app/promotions/[id]/issue-panel";

afterEach(() => vi.unstubAllGlobals());

const initialData: IssueInitialData = {
  candidates: [{ observationId: "observation", storeCode: "001", chainCode: "X", name: "Prodejna",
    observedDate: "2026-01-01", reasonCode: "raw-code", reasonText: "původní text" }],
  candidatePage: 1, candidatesHasMore: false, issues: [{ issueId: "issue", observationId: "observation", status: "OPEN", version: 1,
    observedDate: "2026-01-01", storeCode: "001", chainCode: "X", storeName: "Prodejna" }],
  hasMore: false,
};

describe("issue panel role and initial states", () => {
  it("exposes candidate pagination and reads later pages without caching", async () => {
    const html = renderToStaticMarkup(createElement(IssuePanel, {
      promotionId: "promo", canWrite: true, initialData: { ...initialData, candidatePage: 2, candidatesHasMore: true },
    }));
    expect(html).toContain('aria-label="Stránkování pozorování ISSUE"');
    expect(html).toContain("Další pozorování");
    expect(html).toContain("Stránka 2");
    expect(html).not.toContain("Zobrazeno prvních");
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ candidates: [], page: 2, hasMore: false }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getCandidatePage("promo", 2)).toEqual({ candidates: [], page: 2, hasMore: false });
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/promotions/promo/issues?resource=candidates&page=2", { cache: "no-store" });
  });
  it("offers writers candidate actions and preserves raw import metadata", () => {
    const html = renderToStaticMarkup(createElement(IssuePanel, { promotionId: "promo", canWrite: true, initialData }));
    expect(html).toContain("Založit problém");
    expect(html).toContain("Důvody pozorování");
    expect(html).toContain("raw-code");
    expect(html).toContain("původní text");
    expect(html).toContain("Zobrazit detail");
  });
  it("does not render mutation controls or candidate metadata to readers", () => {
    const html = renderToStaticMarkup(createElement(IssuePanel, { promotionId: "promo", canWrite: false, initialData }));
    expect(html).toContain("Zobrazit detail");
    expect(html).not.toContain("Založit problém");
    expect(html).not.toContain("raw-code");
    expect(html).not.toContain("Přidat vybrané důvody");
  });
  it("distinguishes a failed read from an empty result and offers retry", () => {
    const error = renderToStaticMarkup(createElement(IssuePanel, { promotionId: "promo", canWrite: true, initialData: null }));
    expect(error).toContain("role=\"alert\"");
    expect(error).toContain("Zkusit načíst znovu");
    expect(error).not.toContain("Žádné problémy");
    const empty = renderToStaticMarkup(createElement(IssuePanel, { promotionId: "promo", canWrite: true,
      initialData: { candidates: [], candidatePage: 1, candidatesHasMore: false, issues: [], hasMore: false } }));
    expect(empty).toContain("Žádné problémy");
    expect(empty).toContain("Žádná jednoznačná");
  });
  it("sends only selected appended codes and the visible version to existing APIs", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await issueWrites.create("promo", "observation");
    await issueWrites.reasons("observation", "catalog", ["a", "b"]);
    await issueWrites.command("issue", 4, "action_taken", "Provedený zásah.");
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options.method, options.cache, JSON.parse(options.body)])).toEqual([
      ["/api/v1/promotions/promo/issues", "POST", "no-store", { observationId: "observation" }],
      ["/api/v1/observations/observation/reasons", "POST", "no-store", { catalogVersionId: "catalog", codes: ["a", "b"] }],
      ["/api/v1/issues/issue", "PATCH", "no-store", { expectedVersion: 4, command: { type: "action_taken", text: "Provedený zásah." } }],
    ]);
  });
  it("surfaces API errors instead of reporting success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "Konflikt." } }, { status: 409 })));
    await expect(issueWrites.command("issue", 1, "action_taken", "Provedený zásah.")).rejects.toThrow("Konflikt.");
  });
});
