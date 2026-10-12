import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  addMissingDemoSeedConfig,
  demoSeedCompletionMessage,
  demoUserUpsertSql,
  resolveDemoSeedConfig,
} from "../scripts/seed-policy";

const password = "local-test-only-credential";
const localEnvironment: NodeJS.ProcessEnv = {
  NODE_ENV: "development",
  DEMO_SEED_ENABLED: "true",
  DEMO_SEED_PASSWORD: password,
  DATABASE_URL: "postgresql://promopilot:local@localhost:55432/promopilot",
};

describe("demo seed policy", () => {
  it("adds missing demo seed settings to an existing config without changing existing values", () => {
    const existing = [
      "DATABASE_URL=postgresql://promopilot:db-secret@localhost:5432/promopilot",
      "POSTGRES_PORT=5432",
      "POSTGRES_PASSWORD=postgres-secret",
      "NEXTAUTH_SECRET=auth-secret",
      "",
    ].join("\n");

    const migrated = addMissingDemoSeedConfig(existing, "generated-demo-secret");

    expect(migrated).toBe(`${existing}DEMO_SEED_ENABLED=true\nDEMO_SEED_PASSWORD=generated-demo-secret\n`);
    expect(migrated).toContain("POSTGRES_PASSWORD=postgres-secret");
    expect(migrated).toContain("NEXTAUTH_SECRET=auth-secret");
  });

  it("preserves explicitly configured demo seed values", () => {
    const existing = "DEMO_SEED_ENABLED=false\nDEMO_SEED_PASSWORD=chosen-secret\n";

    expect(addMissingDemoSeedConfig(existing, "generated-demo-secret")).toBe(existing);
  });

  it("rejects production even when demo seeding is explicitly enabled", () => {
    expect(() => resolveDemoSeedConfig({
      ...localEnvironment,
      NODE_ENV: "production",
    })).toThrow();
  });

  it("rejects missing opt-in and never includes credentials in the error", () => {
    let errorMessage = "";
    try {
      resolveDemoSeedConfig({ ...localEnvironment, DEMO_SEED_ENABLED: undefined });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    expect(errorMessage).not.toContain(password);
    expect(errorMessage).not.toContain(localEnvironment.DATABASE_URL);
    expect(errorMessage).toContain("DEMO_SEED_ENABLED=true");
  });

  it("rejects remote databases and missing passwords", () => {
    expect(() => resolveDemoSeedConfig({
      ...localEnvironment,
      DATABASE_URL: "postgresql://user:secret@db.example.test/app",
    })).toThrow();
    expect(() => resolveDemoSeedConfig({ ...localEnvironment, DEMO_SEED_PASSWORD: " " })).toThrow();
  });

  it("accepts an explicitly enabled local configuration without logging credentials", () => {
    const config = resolveDemoSeedConfig(localEnvironment);

    expect(config).toEqual({
      databaseUrl: localEnvironment.DATABASE_URL,
      demoPassword: password,
    });
  });

  it("prints demo account emails without including the configured password", () => {
    const message = demoSeedCompletionMessage(["kam@example.test"]);

    expect(message).toContain("kam@example.test");
    expect(message).not.toContain(password);
  });

  it("does not overwrite an existing demo account password on conflict", async () => {
    const database = new PGlite();
    try {
      await database.exec(`CREATE TABLE users (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        email text UNIQUE NOT NULL,
        password_hash text NOT NULL,
        display_name text NOT NULL
      )`);
      await database.query(demoUserUpsertSql, ["kam@example.test", "old-hash", "Old Name"]);
      await database.query(demoUserUpsertSql, ["kam@example.test", "new-hash", "New Name"]);

      const result = await database.query<{ password_hash: string; display_name: string }>(
        "SELECT password_hash, display_name FROM users WHERE email = $1",
        ["kam@example.test"],
      );
      expect(result.rows[0]).toEqual({ password_hash: "old-hash", display_name: "New Name" });
    } finally {
      await database.close();
    }
  });
});