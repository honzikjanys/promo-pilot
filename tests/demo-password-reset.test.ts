import { compare } from "bcryptjs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Queryable } from "../src/lib/db-types";
import { resetDemoPasswords, runDemoPasswordReset } from "../scripts/reset-demo-passwords";

const configuredPassword = "local-demo-reset-test-password";
const identityRows = [
  { email: "kam@northstar.local", workspaceSlug: "demo-northstar", originalHash: "northstar-old-hash" },
  { email: "kam@morning.local", workspaceSlug: "demo-morning", originalHash: "morning-old-hash" },
];

let engine: PGlite;
let database: Database;

function createDatabase(engineInstance: PGlite): Database {
  const queryable: Queryable = {
    query: async <Row>(text: string, values: readonly unknown[] = []) => {
      const result = await engineInstance.query<Row>(text, [...values]);
      return { rows: result.rows };
    },
  };
  return {
    ...queryable,
    connect: async () => ({ query: queryable.query.bind(queryable), release: () => undefined }),
  };
}

async function insertIdentity(email: string, workspaceSlug: string, passwordHash: string): Promise<void> {
  const user = await engine.query<{ id: string }>(
    "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $1) RETURNING id",
    [email, passwordHash],
  );
  const workspace = await engine.query<{ id: string }>(
    "SELECT id FROM client_workspaces WHERE slug = $1",
    [workspaceSlug],
  );
  await engine.query(
    "INSERT INTO memberships (user_id, workspace_id, role) VALUES ($1, $2, 'requester')",
    [user.rows[0].id, workspace.rows[0].id],
  );
}

async function readHashes(): Promise<Record<string, string>> {
  const result = await engine.query<{ email: string; password_hash: string }>(
    "SELECT email, password_hash FROM users ORDER BY email",
  );
  return Object.fromEntries(result.rows.map(({ email, password_hash }) => [email, password_hash]));
}

beforeEach(async () => {
  engine = new PGlite();
  database = createDatabase(engine);
  await engine.exec(`
    CREATE TABLE client_workspaces (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      slug text UNIQUE NOT NULL
    );
    CREATE TABLE users (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      email text UNIQUE NOT NULL,
      password_hash text NOT NULL,
      display_name text NOT NULL
    );
    CREATE TABLE memberships (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id integer NOT NULL REFERENCES users(id),
      workspace_id integer NOT NULL REFERENCES client_workspaces(id),
      role text NOT NULL,
      UNIQUE (user_id, workspace_id)
    );
    INSERT INTO client_workspaces (slug)
    VALUES ('demo-northstar'), ('demo-morning'), ('demo-other');
  `);
});

afterEach(async () => {
  await engine.close();
});

describe("explicit demo password reset", () => {
  it("updates exactly the two reserved account hashes", async () => {
    for (const identity of identityRows) {
      await insertIdentity(identity.email, identity.workspaceSlug, identity.originalHash);
    }
    await insertIdentity("other@example.test", "demo-northstar", "untouched-hash");

    await resetDemoPasswords(database, configuredPassword);

    const hashes = await readHashes();
    expect(Object.keys(hashes)).toHaveLength(3);
    expect(await compare(configuredPassword, hashes["kam@northstar.local"])).toBe(true);
    expect(await compare(configuredPassword, hashes["kam@morning.local"])).toBe(true);
    expect(hashes["other@example.test"]).toBe("untouched-hash");
  }, 15_000);

  it("rejects a reserved email whose membership is in the wrong workspace", async () => {
    await insertIdentity("kam@northstar.local", "demo-other", "northstar-original-hash");
    await insertIdentity("kam@morning.local", "demo-morning", "morning-original-hash");

    await expect(resetDemoPasswords(database, configuredPassword)).rejects.toThrow(
      "Synchronizace demo hesel selhala; ověř lokální konfiguraci a databázi.",
    );
    expect(await readHashes()).toEqual({
      "kam@morning.local": "morning-original-hash",
      "kam@northstar.local": "northstar-original-hash",
    });
  });

  it("fails atomically when one expected user is missing", async () => {
    await insertIdentity("kam@northstar.local", "demo-northstar", "northstar-original-hash");
    await insertIdentity("other@example.test", "demo-morning", "other-original-hash");

    await expect(resetDemoPasswords(database, configuredPassword)).rejects.toThrow();
    expect(await readHashes()).toEqual({
      "kam@northstar.local": "northstar-original-hash",
      "other@example.test": "other-original-hash",
    });
  });

  it("does not include the configured credential in success data or observable errors", async () => {
    await insertIdentity("kam@northstar.local", "demo-northstar", "northstar-original-hash");
    await insertIdentity("kam@morning.local", "demo-morning", "morning-original-hash");

    const emptyDatabase = new PGlite();
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const originalExitCode = process.exitCode;
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      DEMO_SEED_ENABLED: "true",
      DEMO_SEED_PASSWORD: configuredPassword,
      DATABASE_URL: "postgresql://test-user:test-db-password@localhost/test-db",
    };

    try {
      const success = await runDemoPasswordReset(environment, () => ({
        ...database,
        end: async () => undefined,
      }));
      expect(success).toBe(true);
      expect(stdout.mock.calls.flat().join(" ")).toBe("Hesla demo účtů byla synchronizována.");
      expect(await compare(configuredPassword, (await readHashes())["kam@northstar.local"])).toBe(true);

      const failure = await runDemoPasswordReset(environment, () => ({
        ...createDatabase(emptyDatabase),
        end: async () => undefined,
      }));
      expect(failure).toBe(false);
      expect(stderr.mock.calls.flat().join(" ")).toBe(
        "Synchronizace demo hesel selhala; ověř lokální konfiguraci a databázi.",
      );

      const observableOutput = `${stdout.mock.calls.flat().join(" ")} ${stderr.mock.calls.flat().join(" ")}`;
      expect(observableOutput).not.toContain(configuredPassword);
      expect(observableOutput).not.toContain(environment.DATABASE_URL);
      expect(observableOutput).not.toContain("test-db-password");
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = originalExitCode;
      await emptyDatabase.close();
    }
  }, 15_000);
});