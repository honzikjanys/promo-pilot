import { expect, test } from "@playwright/test";

const baseURL = "http://127.0.0.1:3100";
const e2eDemoPassword = process.env.PROMOPILOT_E2E_DEMO_PASSWORD;

test("login screen renders in the browser", async ({ page }) => {
  const response = await page.goto("/login");

  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Přihlášení" })).toBeVisible();
  await expect(page.getByLabel("E-mail")).toBeVisible();
  await expect(page.getByLabel("Heslo")).toBeVisible();
  await expect(page.locator("form")).toHaveJSProperty("method", "post");
  await expect(page.getByRole("button", { name: "Přihlásit se" })).toBeVisible();
});

if (e2eDemoPassword) {
  test("seeded demo user signs in and sees its promotion", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("E-mail").fill("kam@northstar.local");
    await page.getByLabel("Heslo").fill(e2eDemoPassword);
    const authResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/auth/callback/credentials");
    await page.getByRole("button", { name: "Přihlásit se" }).click();

    const authResponse = await authResponsePromise;
    if (!authResponse.ok()) {
      throw new Error(`Credentials callback returned HTTP ${authResponse.status()}.`);
    }
    const authPayload: unknown = await authResponse.json();
    const authUrl = typeof authPayload === "object" && authPayload !== null
      && "url" in authPayload && typeof authPayload.url === "string"
      ? authPayload.url
      : null;
    if (!authUrl) throw new Error("Credentials callback returned no result URL.");
    const authError = new URL(authUrl, baseURL).searchParams.get("error");
    if (authError) throw new Error(`Credentials callback rejected login: ${authError}.`);

    await expect(page).toHaveURL(`${baseURL}/`);
    await expect(page.getByRole("heading", { name: "Promo akce" })).toBeVisible();
    await expect(page.getByText("NS-DEMO-001", { exact: true })).toBeVisible();
  });
}
