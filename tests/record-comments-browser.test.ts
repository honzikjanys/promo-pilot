import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";

it.skipIf(!existsSync(chromium.executablePath()))("posts text safely, preserves failed drafts, distinguishes roles and resets targets", async () => {
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import { createRoot } from "react-dom/client";
        import { RecordComments } from "./src/app/comments/record-comments";
        function App() {
          const [target, setTarget] = React.useState("stores");
          return <><button onClick={() => setTarget(target === "stores" ? "promotions" : "stores")}>Změnit objekt</button>
            <RecordComments target={target} targetId="object" /></>;
        }
        createRoot(document.getElementById("root")).render(<App />);`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife",
    plugins: [{ name: "css", setup(builder) {
      builder.onLoad({ filter: /\.module\.css$/ }, () => ({
        contents: `export default ${JSON.stringify({ thread: "thread", body: "body", list: "list", form: "form", actions: "actions", disclosure: "disclosure" })}`, loader: "js",
      }));
    } }],
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  const posts: Record<string, unknown>[] = [];
  let actor = "client";
  let readFails = true;
  let postFails = true;
  let malformed = false;
  let pageNumber = 1;
  const comments: Record<string, unknown>[] = [];
  try {
    await page.route("http://fixture.test/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<div id='root'></div>" });
      if (!url.pathname.endsWith("/comments")) return route.fulfill({ status: 404 });
      if (request.method() === "GET") {
        if (readFails) { readFails = false; return route.fulfill({ status: 500, json: { error: { message: "Načtení selhalo." } } }); }
        pageNumber = Number(url.searchParams.get("page") ?? 1);
        return route.fulfill({ json: { comments: pageNumber === 1 ? comments : [], page: pageNumber, hasMore: pageNumber === 1 && comments.length > 0,
          canWrite: actor !== "reader", canUseInternal: actor === "agency" } });
      }
      const body = request.postDataJSON();
      posts.push(body);
      if (postFails) { postFails = false; return route.fulfill({ status: 409, json: { error: { message: "Konflikt při uložení." } } }); }
      if (malformed) return route.fulfill({ json: {} });
      const comment = { id: `c-${posts.length}`, text: body.text, visibility: body.visibility, actorKind: actor === "agency" ? "AGENCY" : "CLIENT", createdAt: "2026-01-01T10:00:00Z" };
      comments.push(comment);
      return route.fulfill({ status: 201, json: { comment } });
    });
    const mount = async () => {
      await page.goto("http://fixture.test/");
      await page.addStyleTag({ content: readFileSync("src/app/comments/record-comments.module.css", "utf8") });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
    };
    await mount();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("Načtení selhalo.");
    expect(await page.getByText("Zatím bez komentářů.").count()).toBe(0);
    await page.getByRole("button", { name: "Znovu načíst komentáře" }).click();
    await expect.poll(() => page.getByText("Zatím bez komentářů.").count()).toBe(1);
    expect(await page.getByLabel("Viditelnost").count()).toBe(0);
    const text = '<img src=x onerror="alert(1)"> Bezpečný komentář.';
    await page.getByLabel("Komentář (10–2000 znaků)").fill(text);
    await page.getByRole("button", { name: "Přidat komentář" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("Konflikt");
    expect(await page.getByLabel("Komentář (10–2000 znaků)").inputValue()).toBe(text);
    expect(posts).toHaveLength(1);
    await page.getByRole("button", { name: "Přidat komentář" }).click();
    await expect.poll(() => page.locator("li .body").filter({ hasText: text }).count()).toBe(1);
    expect(await page.locator("img").count()).toBe(0);
    expect(posts).toEqual([{ text, visibility: "CLIENT" }, { text, visibility: "CLIENT" }]);
    expect(await page.getByLabel("Komentář (10–2000 znaků)").inputValue()).toBe("");
    await page.getByRole("button", { name: "Další", exact: true }).click();
    await expect.poll(() => pageNumber).toBe(2);
    await expect.poll(() => page.getByText("Strana 2").count()).toBe(1);
    await page.getByLabel("Komentář (10–2000 znaků)").fill("Rozepsaný komentář.");
    await page.getByRole("button", { name: "Změnit objekt" }).click();
    await expect.poll(() => page.getByLabel("Komentář (10–2000 znaků)").inputValue()).toBe("");
    actor = "agency";
    await mount();
    await page.getByLabel("Viditelnost").selectOption("AGENCY_INTERNAL");
    await page.getByLabel("Komentář (10–2000 znaků)").fill("Interní agenturní komentář.");
    await page.getByRole("button", { name: "Přidat komentář" }).click();
    await expect.poll(() => page.locator("li .body").filter({ hasText: "Interní agenturní komentář." }).count()).toBe(1);
    expect(posts.at(-1)?.visibility).toBe("AGENCY_INTERNAL");
    expect(await page.getByText("Interní agentura", { exact: true }).count()).toBe(1);
    malformed = true;
    await page.getByLabel("Komentář (10–2000 znaků)").fill("Zachovat při neplatné odpovědi.");
    await page.getByRole("button", { name: "Přidat komentář" }).click();
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("Server nepotvrdil");
    expect(await page.getByLabel("Komentář (10–2000 znaků)").inputValue()).toBe("Zachovat při neplatné odpovědi.");
    actor = "reader";
    await mount();
    await expect.poll(() => page.getByText("Máte přístup pouze pro čtení.").count()).toBe(1);
    expect(await page.locator("textarea").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Přidat komentář" }).count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await browser.close(); }
}, 30_000);
