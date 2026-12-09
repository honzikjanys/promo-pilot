import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";

it.skipIf(!existsSync(chromium.executablePath()))("writes a public comment, reloads conflicts and resets drafts between issues", async () => {
  const issues = ["a", "b"].map((id) => ({
    issueId: id, observationId: `obs-${id}`, status: "OPEN", version: 1,
    observedDate: "2026-01-01", storeCode: id, chainCode: "X", storeName: `Prodejna ${id}`,
  }));
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import { createRoot } from "react-dom/client";
        import { IssuePanel } from "./src/app/promotions/[id]/issue-panel";
        createRoot(document.getElementById("root")).render(React.createElement(IssuePanel, {
          promotionId: "promo", canWrite: true,
          initialData: { candidates: [], candidatePage: 1, candidatesHasMore: false, issues: ${JSON.stringify(issues)}, hasMore: false }
        }));`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife",
    plugins: [{ name: "fixture", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const useRouter = () => ({ refresh() {} });", loader: "js" }));
      builder.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: "export default {}", loader: "js" }));
    } }],
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const commands: { expectedVersion: number; command: Record<string, unknown> }[] = [];
  let version = 1;
  let conflict = true;
  const events = [{ id: "e", eventType: "COMMENT_ADDED", occurredAt: "2026-01-01T10:00:00Z", payload: { text: "Čitelný komentář." } }];
  try {
    await page.route("http://fixture.test/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: "<div id='root'></div>" });
      if (path === "/api/v1/promotions/promo/issues") return route.fulfill({ json: { issues, page: 1, hasMore: false } });
      if (path === "/api/v1/reason-catalog") return route.fulfill({ json: { catalog: null } });
      if (path.startsWith("/api/v1/observations/")) return route.fulfill({ json: { reasons: [] } });
      const issue = issues.find((item) => path === `/api/v1/issues/${item.issueId}`);
      if (issue && request.method() === "GET") return route.fulfill({ json: { issue: { ...issue, version }, events } });
      if (issue && request.method() === "PATCH") {
        const body = request.postDataJSON() as { expectedVersion: number; command: Record<string, unknown> };
        commands.push(body);
        if (conflict) { conflict = false; version++; return route.fulfill({ status: 409, json: { error: { message: "Konflikt" } } }); }
        version++;
        events.push({ id: `e-${version}`, eventType: "COMMENT_ADDED", occurredAt: "2026-01-01T10:00:00Z",
          payload: { text: String(body.command.text) } });
        return route.fulfill({ json: { issue: { ...issue, version } } });
      }
      return route.fulfill({ status: 404 });
    });
    await page.goto("http://fixture.test/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(0).click();
    await expect.poll(() => page.getByText("Čitelný komentář.").count()).toBe(1);
    expect(await page.locator("pre").count()).toBe(0);
    await page.getByLabel("Typ záznamu").selectOption("comment");
    await page.getByLabel("Text (10–2000 znaků)").fill("Veřejný komentář klienta.");
    await page.getByRole("button", { name: "Uložit záznam" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("Aktuální detail byl načten");
    expect(await page.getByLabel("Text (10–2000 znaků)").inputValue()).toBe("Veřejný komentář klienta.");
    await page.getByRole("button", { name: "Uložit záznam" }).click();
    await expect.poll(() => page.getByText("Veřejný komentář klienta.").count()).toBe(1);
    expect(commands).toEqual([
      { expectedVersion: 1, command: { type: "comment", text: "Veřejný komentář klienta." } },
      { expectedVersion: 2, command: { type: "comment", text: "Veřejný komentář klienta." } },
    ]);
    await page.getByLabel("Text (10–2000 znaků)").fill("Rozepsaný komentář A.");
    await page.getByRole("button", { name: "Zobrazit detail" }).nth(1).click();
    await expect.poll(() => page.getByLabel("Text (10–2000 znaků)").inputValue()).toBe("");
    expect(await page.getByLabel("Typ záznamu").inputValue()).toBe("action_taken");
    expect(await page.getByLabel("Viditelnost").count()).toBe(0);
  } finally { await browser.close(); }
}, 30_000);
