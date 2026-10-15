import { describe, expect, it } from "vitest";
import type { Database } from "@/lib/db-types";
import { bootstrapFirstAgencyAdmin, resolveAgencyBootstrapConfig } from "../scripts/agency-bootstrap-policy";

describe("agency admin bootstrap guard", () => {
  it("requires a non-production environment and an effective loopback PostgreSQL host", () => {
    expect(() => resolveAgencyBootstrapConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://user:password@localhost:55432/promopilot",
      AGENCY_ADMIN_EMAIL: "owner@example.test",
    })).toThrow("zakázán v produkčním prostředí");
    expect(() => resolveAgencyBootstrapConfig({
      NODE_ENV: "development",
      DATABASE_URL: "postgres://user:password@db.example.test/promopilot",
      AGENCY_ADMIN_EMAIL: "owner@example.test",
    })).toThrow("pouze proti lokální PostgreSQL");
    expect(() => resolveAgencyBootstrapConfig({
      NODE_ENV: "development",
      DATABASE_URL: "not-a-database-url",
      AGENCY_ADMIN_EMAIL: "owner@example.test",
    })).toThrow("platnou lokální PostgreSQL");
  });

  it("requires an explicit valid existing-user email without accepting credentials as input", () => {
    expect(() => resolveAgencyBootstrapConfig({
      NODE_ENV: "development",
      DATABASE_URL: "postgres://user:password@127.0.0.1:55432/promopilot",
    })).toThrow("explicitní AGENCY_ADMIN_EMAIL");
    expect(resolveAgencyBootstrapConfig({
      NODE_ENV: "development",
      DATABASE_URL: "postgres://user:password@[::1]:55432/promopilot",
      AGENCY_ADMIN_EMAIL: "Owner@Example.test",
    })).toMatchObject({ email: "owner@example.test" });
  });

  it("refuses to replace the existing first admin and rolls back without inserting a second one", async () => {
    const statements: string[] = [];
    const database: Database = {
      query: async <Row>() => ({ rows: [] as Row[] }),
      connect: async () => ({
        query: async <Row>(text: string) => {
          statements.push(text);
          if (text.includes("SELECT user_id FROM agency_memberships")) {
            return { rows: [{ user_id: "first-admin" }] as Row[] };
          }
          return { rows: [] as Row[] };
        },
        release: () => undefined,
      }),
    };

    await expect(bootstrapFirstAgencyAdmin(database, "owner@example.test"))
      .rejects.toThrow("Bootstrap správce agentury selhal");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((statement) => statement.includes("INSERT INTO agency_memberships"))).toBe(false);
  });

  it("fails closed when an existing-user email matches more than one case-insensitive account", async () => {
    const statements: string[] = [];
    const database: Database = {
      query: async <Row>() => ({ rows: [] as Row[] }),
      connect: async () => ({
        query: async <Row>(text: string) => {
          statements.push(text);
          if (text.includes("SELECT id FROM users")) {
            return { rows: [{ id: "account-one" }, { id: "account-two" }] as Row[] };
          }
          return { rows: [] as Row[] };
        },
        release: () => undefined,
      }),
    };

    await expect(bootstrapFirstAgencyAdmin(database, "owner@example.test"))
      .rejects.toThrow("Bootstrap správce agentury selhal");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((statement) => statement.includes("INSERT INTO agency_memberships"))).toBe(false);
  });
});