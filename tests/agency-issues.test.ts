import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db-types";
import { IssueForbidden, IssueInputError, listAgencyIssues } from "@/lib/issue-service";
import { AgencyIssues, sendAgencyCommand } from "@/app/agency/issues/agency-issues";

afterEach(() => vi.unstubAllGlobals());

describe("agency issue list paging", () => {
  it("uses a single scoped query, returns 50 and binds the bounded offset", async () => {
    const row = { issueId: "issue", version: 1, status: "OPEN", assignedTo: null, assignedName: null,
      dueAt: null, observedDate: "2026-01-01", workspaceName: "Prostor", promotionCode: "A",
      promotionTitle: "Akce", storeCode: "01", chainCode: "X", storeName: "Prodejna" };
    const query = vi.fn().mockResolvedValue({ rows: Array.from({ length: 51 }, (_, index) => ({ ...row, issueId: String(index) })) });
    const db = { query } as Queryable;
    const result = await listAgencyIssues(db, "coordinator", 2);
    expect(result.issues).toHaveLength(50);
    expect(result.hasMore).toBe(true);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][1]).toEqual(["coordinator", 50]);
    expect(query.mock.calls[0][0]).toContain("role = 'agency_coordinator'");
    expect(query.mock.calls[0][0]).toContain("assignment.coordinator_user_id = coordinator.user_id");
    expect(query.mock.calls[0][0]).toContain("issue.workspace_id = assignment.workspace_id");
    query.mockResolvedValueOnce({ rows: [{ issueId: null }] });
    expect(await listAgencyIssues(db, "coordinator", 1000)).toEqual({ issues: [], page: 1000, hasMore: false });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(listAgencyIssues(db, "admin")).rejects.toBeInstanceOf(IssueForbidden);
    await expect(listAgencyIssues(db, "coordinator", 1001)).rejects.toBeInstanceOf(IssueInputError);
  });
});

describe("agency issue UI", () => {
  it("distinguishes empty and failed initial loads and provides retry", () => {
    const error = renderToStaticMarkup(createElement(AgencyIssues, { initial: null, userId: "me" }));
    expect(error).toContain('role="alert"');
    expect(error).toContain("Načíst znovu");
    const empty = renderToStaticMarkup(createElement(AgencyIssues, {
      initial: { issues: [], page: 1, hasMore: false }, userId: "me",
    }));
    expect(empty).toContain("Žádné problémy");
    expect(empty).toContain('aria-label="Stránkování problémů"');
  });
  it("sends the visible version with transition, internal note, cause, assignment and due commands", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ issue: {} }));
    vi.stubGlobal("fetch", fetchMock);
    const commands = [
      { type: "transition", status: "IN_PROGRESS" },
      { type: "action_taken", text: "Interní záznam.", visibility: "AGENCY_INTERNAL" },
      { type: "cause_confirmation", text: "Potvrzená příčina.", visibility: "CLIENT" },
      { type: "assignment", assignedTo: "me" },
      { type: "assignment", assignedTo: null },
      { type: "due_date", dueAt: "2026-01-01T10:00:00.000Z" },
    ];
    for (const [index, command] of commands.entries()) await sendAgencyCommand("issue", index + 1, command);
    expect(fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual(
      commands.map((command, index) => ({ expectedVersion: index + 1, command })));
    expect(fetchMock.mock.calls.every(([, options]) => options.cache === "no-store")).toBe(true);
  });
  it("makes stale writes actionable without leaking error detail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "private" } }, { status: 409 })));
    await expect(sendAgencyCommand("issue", 4, { type: "transition", status: "RESOLVED" }))
      .rejects.toThrow("Načtěte aktuální detail");
  });
});
