import { describe, expect, it } from "vitest";
import type { Database, TransactionClient } from "@/lib/db-types";
import { issueHttpError } from "@/lib/issue-http";
import { createCurrentIssue, createIssue, IssueConflict, IssueForbidden } from "@/lib/issue-service";

// Model the row lock, not PostgreSQL itself: both requests must reach the lock
// before the first insert is allowed to proceed.
describe("issue creation serialization model", () => {
  it("rechecks current candidates after acquiring workspace and promotion locks", async () => {
    const observationId = "40000000-0000-4000-8000-000000000001";
    const promotionId = "40000000-0000-4000-8000-000000000002";
    const queries: string[] = [];
    let reads = 0;
    const marker = { observationId: null };
    const client: TransactionClient = {
      query: async <Row>(sql: string) => {
        queries.push(sql);
        let rows: unknown[] = [];
        if (sql.includes("WITH visible AS")) {
          expect(sql).toContain("target.id = $4");
          expect(sql).toContain("AND winner.id = $4");
          expect(sql).toContain("existing.observation_id = winner.id");
          expect(sql).toContain("existing.workspace_id = promotion.workspace_id");
          expect(sql).toContain("existing.promotion_id = promotion.id");
          expect(sql).not.toContain("OFFSET");
          reads++;
          rows = reads === 1 ? [marker, { observationId }] : [marker];
        } else if (sql.includes("AS allowed")) {
          rows = [{ allowed: true }];
        } else if (sql.includes('SELECT workspace_id AS "workspaceId"')) {
          rows = [{ workspaceId: "workspace" }];
        }
        return { rows: rows as Row[] };
      },
      release: () => undefined,
    };
    const db: Database = { query: client.query, connect: async () => client };
    await expect(createCurrentIssue(db, "actor", promotionId, { observationId })).rejects.toBeInstanceOf(IssueConflict);
    expect(reads).toBe(2);
    expect(queries.findIndex((sql) => sql.includes("client_workspaces WHERE"))).toBeLessThan(
      queries.findIndex((sql) => sql.includes("promotions WHERE id = $1 AND workspace_id")));
    expect(queries.some((sql) => sql.includes("INSERT INTO issues"))).toBe(false);
    expect(queries).toContain("ROLLBACK");
  });

  it("rejects a reader before any exclusive workspace, promotion or observation lock", async () => {
    const observationId = "40000000-0000-4000-8000-000000000001";
    const promotionId = "40000000-0000-4000-8000-000000000002";
    const queries: string[] = [];
    const client: TransactionClient = {
      query: async <Row>(sql: string) => {
        queries.push(sql);
        const rows = sql.includes("WITH visible AS") ? [{ observationId: null }, { observationId }]
          : sql.includes("AS allowed") ? [{ allowed: false }] : [];
        return { rows: rows as Row[] };
      },
      release: () => undefined,
    };
    const db: Database = { query: client.query, connect: async () => client };
    await expect(createCurrentIssue(db, "reader", promotionId, { observationId })).rejects.toBeInstanceOf(IssueForbidden);
    expect(queries.some((sql) => sql.includes("AS allowed"))).toBe(true);
    expect(queries.some((sql) => /FOR\s+UPDATE/i.test(sql))).toBe(false);
    expect(queries).toContain("ROLLBACK");
  });

  it("rechecks the write role under the final scope lock if it changed after preflight", async () => {
    const observationId = "40000000-0000-4000-8000-000000000001";
    const promotionId = "40000000-0000-4000-8000-000000000002";
    const queries: string[] = [];
    const client: TransactionClient = {
      query: async <Row>(sql: string) => {
        queries.push(sql);
        let rows: unknown[] = [];
        if (sql.includes("WITH visible AS")) rows = [{ observationId: null }, { observationId }];
        else if (sql.includes("AS allowed")) rows = [{ allowed: true }];
        else if (sql.includes('SELECT workspace_id AS "workspaceId"')) rows = [{ workspaceId: "workspace" }];
        else if (sql.includes("FOR UPDATE OF observation")) rows = [{
          observationId, workspaceId: "workspace", promotionId, revisionId: "revision", actorKind: "CLIENT",
        }];
        else if (sql.includes("FOR SHARE OF member")) rows = [{ id: "membership", role: "reader" }];
        return { rows: rows as Row[] };
      },
      release: () => undefined,
    };
    const db: Database = { query: client.query, connect: async () => client };
    await expect(createCurrentIssue(db, "actor", promotionId, { observationId })).rejects.toBeInstanceOf(IssueForbidden);
    expect(queries.some((sql) => sql.includes("FOR UPDATE OF observation"))).toBe(true);
    expect(queries.some((sql) => sql.includes("FOR SHARE OF member"))).toBe(true);
    expect(queries.some((sql) => sql.includes("INSERT INTO issues"))).toBe(false);
    expect(queries).toContain("ROLLBACK");
  });

  it("serializes two creators and maps the loser to HTTP 409", async () => {
    const observationId = "40000000-0000-4000-8000-000000000001";
    const promotionId = "40000000-0000-4000-8000-000000000002";
    const actor = "40000000-0000-4000-8000-000000000003";
    const row = {
      observationId, promotionId, workspaceId: "workspace", revisionId: "revision", storeId: "store",
      status: "ISSUE", actorKind: "CLIENT", observedAt: null, observedDate: "2026-10-12",
      timePrecision: "DATE",
    };
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
    let secondArrived!: () => void;
    const secondAtLock = new Promise<void>((resolve) => { secondArrived = resolve; });
    let owner = false;
    let issueExists = false;
    let lockAttempts = 0;
    const db: Database = {
      query: async () => { throw new Error("unexpected pool query"); },
      connect: async () => {
        let ownsLock = false;
        const client: TransactionClient = {
          query: async <Row>(sql: string) => {
            let rows: unknown[] = [];
            if (sql.includes("FROM status_observations observation")) {
              expect(sql).toContain("FOR UPDATE OF observation");
              lockAttempts++;
              if (owner) {
                secondArrived();
                await unlocked;
              }
              owner = true;
              ownsLock = true;
              rows = [row];
            } else if (sql.includes("SELECT member.id")) {
              expect(sql).toContain("FOR SHARE OF member");
              rows = [{ id: "membership", role: "requester" }];
            } else if (sql.includes("SELECT 1 FROM issues WHERE observation_id")) {
              rows = issueExists ? [{}] : [];
            } else if (sql.includes("INSERT INTO issues")) {
              await secondAtLock;
              issueExists = true;
              rows = [{ ...row, issueId: "issue", version: 1 }];
            } else if (sql === "COMMIT" || sql === "ROLLBACK") {
              if (ownsLock) { owner = false; unlock(); }
            } else if (sql !== "BEGIN" && !sql.includes("INSERT INTO issue_events")) {
              throw new Error("unexpected query in serialization model");
            }
            return { rows: rows as Row[] };
          },
          release: () => undefined,
        };
        return client;
      },
    };

    const results = await Promise.allSettled([
      createIssue(db, actor, promotionId, { observationId }),
      createIssue(db, actor, promotionId, { observationId }),
    ]);
    expect(lockAttempts).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.find((result) => result.status === "rejected");
    expect(loser?.status).toBe("rejected");
    if (loser?.status !== "rejected") throw new Error("missing conflict");
    expect(loser.reason).toBeInstanceOf(IssueConflict);
    expect(issueHttpError(loser.reason).status).toBe(409);
  });
});
