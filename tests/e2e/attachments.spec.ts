import { expect, test } from "@playwright/test";

const password = process.env.PROMOPILOT_E2E_DEMO_PASSWORD;

// UI interaction test with synthetic, intercepted attachment responses; never writes attachment data.
if (password) {
  test("attachment section retries, uploads and removes in the draft UI", async ({ page }) => {
    let firstRead = true;
    let hasFile = false;
    const id = "40000000-0000-4000-8000-000000000003";
    await page.route(/\/api\/v1\/promotions\/[^/]+\/revisions\/[^/]+\/attachments(?:\/[^/]+)?$/, async (route) => {
      const request = route.request();
      if (request.method() === "GET") {
        if (firstRead) {
          firstRead = false;
          await route.fulfill({ status: 500, json: { error: { message: "Chyba" } } });
        } else {
          await route.fulfill({ json: { attachments: hasFile ? [{ id, filename: "test.png", byteSize: 64, sha256: "a".repeat(64) }] : [] } });
        }
      } else if (request.method() === "POST") {
        expect(request.headers()["content-type"]).toBe("image/png");
        hasFile = true;
        await route.fulfill({ status: 201, json: { attachment: { id } } });
      } else if (request.method() === "DELETE") {
        hasFile = false;
        await route.fulfill({ json: { removed: true } });
      } else await route.abort();
    });
    await page.goto("/login");
    await page.getByLabel("E-mail").fill("kam@northstar.local");
    await page.getByLabel("Heslo").fill(password);
    await page.getByRole("button", { name: "Přihlásit se" }).click();
    await expect(page.getByRole("heading", { name: "Promo akce" })).toBeVisible();
    await page.getByRole("link").filter({ hasText: "NS-DEMO-001" }).click();
    const section = page.getByRole("region", { name: "Přílohy" });
    await expect(section.getByRole("alert")).toBeVisible();
    await section.getByRole("button", { name: "Zkusit načíst znovu" }).click();
    await expect(section.getByText("Žádné přílohy v této revizi.")).toBeVisible();
    await section.getByLabel("Vyberte obrázek PNG nebo JPEG").setInputFiles({
      name: "test.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64"),
    });
    await section.getByRole("button", { name: "Nahrát přílohu" }).click();
    await expect(section.getByRole("link", { name: "test.png" })).toBeVisible();
    await section.getByRole("button", { name: "Odebrat test.png" }).click();
    await expect(section.getByText("Žádné přílohy v této revizi.")).toBeVisible();
  });
}
