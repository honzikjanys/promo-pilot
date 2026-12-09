import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";

// Self-contained browser interaction test: intercepted synthetic HTTP, no application DB.
it.skipIf(!existsSync(chromium.executablePath()))("operates the agency detail and recovers from a stale version", async () => {
  const bundle = await build({
    stdin: {
      contents: `import React from "react";
        import { createRoot } from "react-dom/client";
        import { AgencyIssues } from "./src/app/agency/issues/agency-issues";
        createRoot(document.getElementById("root")).render(React.createElement(AgencyIssues, {
          userId: "me", initial: { page: 1, hasMore: false, issues: [{
            issueId: "issue", version: 1, status: "OPEN", assignedTo: null, assignedName: null,
            dueAt: null, observedDate: "2026-01-01", workspaceName: "Prostor",
            promotionCode: "A", promotionTitle: "Akce", storeCode: "01", chainCode: "X", storeName: "Prodejna"
          }] }
        }));`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife",
    plugins: [{ name: "ignore-css", setup(builder) {
      builder.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: "export default {}", loader: "js" }));
    } }],
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ timezoneId: "Europe/Prague" });
  let version = 1;
  let status = "OPEN";
  let assignedTo: string | null = null;
  let conflict = false;
  const commands: { expectedVersion: number; command: Record<string, unknown> }[] = [];
  const timeline = [{ id: "event", eventType: "COMMENT_ADDED", actorKind: "AGENCY",
    occurredAt: "2026-01-01T10:00:00Z", visibility: "AGENCY_INTERNAL", payload: { text: "Interní historie." } }];
  const issue = () => ({ issueId: "issue", version, status, assignedTo });
  try {
    await page.route("http://fixture.test/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: "<div id='root'></div>" });
      if (path === "/api/v1/agency/issues") return route.fulfill({ json: {
        page: 1, hasMore: false, issues: [{ ...issue(), assignedName: assignedTo ? "Koordinátor" : null,
          dueAt: null, observedDate: "2026-01-01", workspaceName: "Prostor", promotionCode: "A",
          promotionTitle: "Akce", storeCode: "01", chainCode: "X", storeName: "Prodejna" }],
      } });
      if (path === "/api/v1/issues/issue" && request.method() === "GET") return route.fulfill({ json: { issue: issue(), events: timeline } });
      if (path === "/api/v1/issues/issue" && request.method() === "PATCH") {
        const body = request.postDataJSON() as { expectedVersion: number; command: Record<string, unknown> };
        commands.push(body);
        if (conflict) { conflict = false; version++; return route.fulfill({ status: 409, json: { error: { message: "stale" } } }); }
        version++;
        if (body.command.type === "transition") status = String(body.command.status);
        if (body.command.type === "assignment") assignedTo = body.command.assignedTo as string | null;
        if (body.command.type === "comment") timeline.push({ id: `event-${version}`, eventType: "COMMENT_ADDED",
          actorKind: "AGENCY", occurredAt: "2026-01-01T10:00:00Z",
          visibility: String(body.command.visibility), payload: { text: String(body.command.text) } });
        return route.fulfill({ json: { issue: issue() } });
      }
      return route.fulfill({ status: 404 });
    });
    await page.goto("http://fixture.test/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole("button", { name: "Zobrazit detail" }).click();
    await expect.poll(() => page.getByText("Interní historie.").count()).toBe(1);
    await page.getByRole("button", { name: "Změnit stav: V řešení" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 2").count()).toBe(1);
    await page.getByLabel("Viditelnost").selectOption("AGENCY_INTERNAL");
    await page.getByLabel("Typ záznamu").selectOption("comment");
    await page.getByLabel("Text záznamu").fill("Interní poznámka k řešení.");
    await page.getByRole("button", { name: "Přidat záznam" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 3").count()).toBe(1);
    await expect.poll(() => page.getByText("Interní poznámka k řešení.").count()).toBe(1);
    expect(await page.locator("pre").count()).toBe(0);
    await page.getByLabel("Typ záznamu").selectOption("cause_confirmation");
    await page.getByLabel("Text záznamu").fill("Výslovně potvrzená příčina.");
    await page.getByRole("button", { name: "Přidat záznam" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 4").count()).toBe(1);
    await page.getByRole("button", { name: "Přiřadit mně" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 5").count()).toBe(1);
    await page.getByRole("button", { name: "Odebrat přiřazení" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 6").count()).toBe(1);
    await page.getByLabel("Termín (místní čas počítače)").fill("2026-01-15T12:00");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 7").count()).toBe(1);
    conflict = true;
    await page.getByRole("button", { name: "Změnit stav: Vyřešeno" }).click();
    await expect.poll(() => page.getByRole("alert").count()).toBe(1);
    await page.getByRole("button", { name: "Načíst znovu" }).click();
    await expect.poll(() => page.getByText("Stav: V řešení · verze 8").count()).toBe(1);
    expect(commands).toEqual([
      { expectedVersion: 1, command: { type: "transition", status: "IN_PROGRESS" } },
      { expectedVersion: 2, command: { type: "comment", text: "Interní poznámka k řešení.", visibility: "AGENCY_INTERNAL" } },
      { expectedVersion: 3, command: { type: "cause_confirmation", text: "Výslovně potvrzená příčina.", visibility: "AGENCY_INTERNAL" } },
      { expectedVersion: 4, command: { type: "assignment", assignedTo: "me" } },
      { expectedVersion: 5, command: { type: "assignment", assignedTo: null } },
      { expectedVersion: 6, command: { type: "due_date", dueAt: "2026-01-15T11:00:00.000Z" } },
      { expectedVersion: 7, command: { type: "transition", status: "RESOLVED" } },
    ]);
  } finally { await browser.close(); }
}, 30_000);

async function twoIssueFixture(initialDue: string | null = "2026-01-15T11:00:45.123Z") {
  const issues = [
    { issueId: "a", version: 1, status: "OPEN", assignedTo: null, assignedName: null,
      dueAt: initialDue, observedDate: "2026-01-01", workspaceName: "Prostor A",
      promotionCode: "A", promotionTitle: "Akce A", storeCode: "01", chainCode: "X", storeName: "Prodejna A" },
    { issueId: "b", version: 1, status: "OPEN", assignedTo: null, assignedName: null,
      dueAt: null as string | null, observedDate: "2026-01-01", workspaceName: "Prostor B",
      promotionCode: "B", promotionTitle: "Akce B", storeCode: "02", chainCode: "X", storeName: "Prodejna B" },
  ];
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import { createRoot } from "react-dom/client";
        import { AgencyIssues } from "./src/app/agency/issues/agency-issues";
        createRoot(document.getElementById("root")).render(React.createElement(AgencyIssues, {
          userId: "me", initial: { page: 1, hasMore: false, issues: ${JSON.stringify(issues)} }
        }));`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife",
    plugins: [{ name: "ignore-css", setup(builder) {
      builder.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: "export default {}", loader: "js" }));
    } }],
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ timezoneId: "Europe/Prague" });
  const commands: { issueId: string; expectedVersion: number; command: Record<string, unknown> }[] = [];
  await page.route("http://fixture.test/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<div id='root'></div>" });
    if (path === "/api/v1/agency/issues") return route.fulfill({ json: { issues, page: 1, hasMore: false } });
    const issue = issues.find((item) => path === `/api/v1/issues/${item.issueId}`);
    if (issue && request.method() === "GET") return route.fulfill({ json: { issue, events: [] } });
    if (issue && request.method() === "PATCH") {
      const body = request.postDataJSON() as { expectedVersion: number; command: Record<string, unknown> };
      commands.push({ issueId: issue.issueId, ...body });
      issue.version++;
      if (body.command.type === "due_date") issue.dueAt = body.command.dueAt as string | null;
      return route.fulfill({ json: { issue } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("http://fixture.test/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return { browser, page, commands };
}

it.skipIf(!existsSync(chromium.executablePath()))("pre-fills a due date and only clears it through the explicit action", async () => {
  const { browser, page, commands } = await twoIssueFixture();
  try {
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    const due = page.getByLabel("Termín (místní čas počítače)");
    await expect.poll(() => due.inputValue()).toBe("2026-01-15T12:00:45.123");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    expect(commands).toEqual([]);
    await due.fill("");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    expect(commands).toEqual([]);
    expect(await due.evaluate((element: HTMLInputElement) => element.validity.valueMissing)).toBe(true);
    await page.getByRole("button", { name: "Odebrat termín" }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands).toEqual([{ issueId: "a", expectedVersion: 1, command: { type: "due_date", dueAt: null } }]);
    await expect.poll(() => page.getByText("Stav: Otevřeno · verze 2").count()).toBe(1);
    expect(await due.inputValue()).toBe("");
  } finally { await browser.close(); }
}, 30_000);

it.skipIf(!existsSync(chromium.executablePath()))("rejects a nonexistent Prague spring time without normalizing it", async () => {
  const { browser, page, commands } = await twoIssueFixture();
  try {
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    const due = page.getByLabel("Termín (místní čas počítače)");
    await due.fill("2027-03-28T02:30");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("neexistuje");
    expect(commands).toEqual([]);
    await due.fill("2027-03-28T03:30");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands).toEqual([{ issueId: "a", expectedVersion: 1,
      command: { type: "due_date", dueAt: "2027-03-28T01:30:00.000Z" } }]);
  } finally { await browser.close(); }
}, 30_000);

it.skipIf(!existsSync(chromium.executablePath()))("rejects an ambiguous Prague autumn time without choosing an occurrence", async () => {
  const { browser, page, commands } = await twoIssueFixture();
  try {
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    const due = page.getByLabel("Termín (místní čas počítače)");
    await due.fill("2027-10-31T02:30");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("dvojznačný");
    expect(commands).toEqual([]);
    await due.fill("2027-10-31T03:30");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands).toEqual([{ issueId: "a", expectedVersion: 1,
      command: { type: "due_date", dueAt: "2027-10-31T02:30:00.000Z" } }]);
  } finally { await browser.close(); }
}, 30_000);

it.skipIf(!existsSync(chromium.executablePath())).each([
  "2027-10-31T00:30:00.000Z", "2027-10-31T01:30:00.000Z",
])("preserves existing ambiguous occurrence %s until explicitly removed", async (initialDue) => {
  const { browser, page, commands } = await twoIssueFixture(initialDue);
  try {
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    const due = page.getByLabel("Termín (místní čas počítače)");
    await expect.poll(() => due.inputValue()).toBe("2027-10-31T02:30");
    await page.getByRole("button", { name: "Uložit termín" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("nezměnil");
    expect(commands).toEqual([]);
    await page.getByRole("button", { name: "Odebrat termín" }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands).toEqual([{ issueId: "a", expectedVersion: 1, command: { type: "due_date", dueAt: null } }]);
  } finally { await browser.close(); }
}, 30_000);

it.skipIf(!existsSync(chromium.executablePath()))("does not carry a text draft or its visibility to another issue", async () => {
  const { browser, page, commands } = await twoIssueFixture();
  try {
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    await page.getByLabel("Text záznamu").fill("Důvěrný rozepsaný text problému A.");
    await page.getByLabel("Viditelnost").selectOption("AGENCY_INTERNAL");
    await page.getByLabel("Typ záznamu").selectOption("cause_confirmation");
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(1).click();
    await expect.poll(() => page.getByText("Prostor B · B · Akce B · X 02 · Prodejna B").count()).toBe(1);
    expect(await page.getByLabel("Text záznamu").inputValue()).toBe("");
    expect(await page.getByLabel("Viditelnost").inputValue()).toBe("CLIENT");
    expect(await page.getByLabel("Typ záznamu").inputValue()).toBe("action_taken");
    await page.getByRole("button", { name: "Přidat záznam" }).click();
    expect(commands).toEqual([]);
    await page.getByLabel("Text záznamu").fill("Veřejný záznam problému B.");
    await page.getByRole("button", { name: "Přidat záznam" }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands).toEqual([{ issueId: "b", expectedVersion: 1,
      command: { type: "action_taken", text: "Veřejný záznam problému B.", visibility: "CLIENT" } }]);
  } finally { await browser.close(); }
}, 30_000);
