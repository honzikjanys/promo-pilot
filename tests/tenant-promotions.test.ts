import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  createPromotion,
  getPromotion,
  listPromotions,
  promotionInputSchema,
  WorkspaceAccessError,
} from "@/lib/promotion-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
let engine: PGlite;
let db: Database;
let userA: string;
let userB: string;
let workspaceA: string;
let workspaceB: string;
let promotionB: string;
let revisionB: string;

beforeEach(async () => {
  engine = new PGlite();
  const queryable: Queryable = {
    query: async <Row>(text: string, values: readonly unknown[] = []) => {
      if (values.length === 0 && text.split(";").filter((statement) => statement.trim()).length > 1) {
        await engine.exec(text);
        return { rows: [] as Row[] };
      }
      const result = await engine.query<Row>(text, [...values]);
      return { rows: result.rows };
    },
  };
  db = {
    ...queryable,
    connect: async () => ({ query: queryable.query.bind(queryable), release: () => undefined }),
  };
  await applyMigrations(db, migrationDirectory);
  const users = await engine.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ('client-a@example.test', 'not-a-real-password', 'Klient A'),
            ('client-b@example.test', 'not-a-real-password', 'Klient B')
     RETURNING id`,
  );
  [userA, userB] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    `INSERT INTO organizations (name) VALUES ('Demo A'), ('Demo B') RETURNING id`,
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'workspace-a'), ($2, 'Workspace B', 'workspace-b')
     RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspaceA, workspaceB] = workspaces.rows.map((workspace) => workspace.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'requester'), ($3, $4, 'requester')`,
    [userA, workspaceA, userB, workspaceB],
  );
  const inserted = await engine.query<{ id: string }>(
    `INSERT INTO promotions (workspace_id, promotion_code, created_by)
     VALUES ($1, 'B-ONLY-001', $2) RETURNING id`,
    [workspaceB, userB],
  );
  promotionB = inserted.rows[0].id;
  const revision = await engine.query<{ id: string }>(
    `INSERT INTO promotion_revisions
       (promotion_id, workspace_id, revision_no, title, product_name,
        promotion_type, start_date, end_date, snapshot, content_hash, created_by, revision_operation)
     VALUES ($1, $2, 1, 'Jen nase', 'Kava', 'CDU', '2026-10-12', '2026-10-14',
             '{"schemaVersion":1}', repeat('a', 64), $3, 'CREATE')
     RETURNING id`,
    [promotionB, workspaceB, userB],
  );
  revisionB = revision.rows[0].id;
  await engine.query(
    `UPDATE promotions SET current_revision_id = $1 WHERE id = $2`,
    [revisionB, promotionB],
  );
});

afterEach(async () => {
  await engine.close();
});

describe("AC01 tenant isolation", () => {
  it("does not return another workspace's promotion when a client changes the object ID", async () => {
    await expect(getPromotion(db, userA, promotionB)).resolves.toBeNull();
  });

  it("rejects an unassigned workspace ID before listing promotions", async () => {
    await expect(listPromotions(db, userA, workspaceB)).rejects.toBeInstanceOf(
      WorkspaceAccessError,
    );
  });

  it("returns only promotions belonging to the requested membership scope", async () => {
    await expect(listPromotions(db, userA, workspaceA)).resolves.toEqual([]);
  });

  it("rejects a cross-workspace current revision relationship in the database", async () => {
    const otherPromotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'A-TEST-001', $2) RETURNING id`,
      [workspaceA, userA],
    );
    await expect(engine.query(
      "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
      [revisionB, otherPromotion.rows[0].id],
    )).rejects.toThrow();
  });

  it("creates a stable promotion ID with an immutable inclusive DATE revision", async () => {
    const transactionalDb: Database = {
      ...db,
      connect: async () => ({
        query: db.query.bind(db),
        release: () => undefined,
      }),
    };
    const input = promotionInputSchema.parse({
      workspaceId: workspaceA,
      code: "A-NEW-001",
      title: "Podzimni akce",
      productName: "Kava 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
    });

    const created = await createPromotion(transactionalDb, userA, input);
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.revisionNo).toBe(1);
    expect(created.startDate).toBe("2026-11-02");
    expect(created.endDate).toBe("2026-11-15");
    await expect(engine.query(
      "UPDATE promotion_revisions SET title = 'Changed' WHERE id = $1",
      [created.revisionId],
    )).rejects.toThrow("promotion revisions are immutable");
  });
});