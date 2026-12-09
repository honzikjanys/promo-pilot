import { describe, expect, it } from "vitest";
import { assertE2EDatabaseUrl } from "../scripts/e2e-database-url";

describe("E2E database URL guard", () => {
  const localDatabaseUrl = "postgresql://promopilot:test@127.0.0.1:55555/promopilot";

  it("accepts the isolated local smoke database", () => {
    expect(() => assertE2EDatabaseUrl(localDatabaseUrl)).not.toThrow();
  });

  it("rejects connection parameters that can override the guarded host or port", () => {
    expect(() => assertE2EDatabaseUrl(`${localDatabaseUrl}?host=example.com`)).toThrow();
    expect(() => assertE2EDatabaseUrl(`${localDatabaseUrl}?port=5432`)).toThrow();
  });
});
