import { describe, expect, it } from "vitest";
import type { Database, TransactionClient } from "@/lib/db-types";
import { issueHttpError } from "@/lib/issue-http";
import { createIssue, IssueConflict } from "@/lib/issue-service";

// Model the row lock, not PostgreSQL itself: both requests must reach the lock
// before the first insert is allowed to proceed.
describe("issue creation serialization model", () => {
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
