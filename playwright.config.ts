import { defineConfig, devices } from "@playwright/test";
import { assertE2EDatabaseUrl } from "./scripts/e2e-database-url";

const baseURL = "http://127.0.0.1:3100";
const e2eDatabaseUrl = process.env.PROMOPILOT_E2E_DATABASE_URL;
const e2eDemoPassword = process.env.PROMOPILOT_E2E_DEMO_PASSWORD;

if (Boolean(e2eDatabaseUrl) !== Boolean(e2eDemoPassword)) {
  throw new Error("DB-backed smoke vyžaduje současně testovací DATABASE_URL i demo heslo.");
}

if (e2eDatabaseUrl) assertE2EDatabaseUrl(e2eDatabaseUrl);

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  reporter: "list",
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  use: {
    baseURL,
  },
  webServer: {
    command: "npm run dev -- --hostname 127.0.0.1 --port 3100",
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: e2eDatabaseUrl ?? "postgresql://smoke:smoke@127.0.0.1:1/smoke",
      NEXTAUTH_SECRET: "promo-pilot-local-smoke-only-secret",
      NEXTAUTH_URL: baseURL,
      NEXT_TELEMETRY_DISABLED: "1",
      PROMOPILOT_SMOKE_TEST: "1",
      PROMOPILOT_E2E_DATABASE_URL: "",
      PROMOPILOT_E2E_DEMO_PASSWORD: "",
    },
  },
});
