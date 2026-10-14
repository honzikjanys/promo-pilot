import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  createStorePanel,
  createStorePanelSchema,
  listStorePanelRevisions,
  listStorePanels,
  StorePanelAccessError,
  StorePanelConflictError,
  StorePanelForbiddenError,
  StorePanelNotFoundError,
  StorePanelValidationError,
  storePanelListQuerySchema,
  storePanelRevisionQuerySchema,
  updateStorePanel,
} from "@/lib/store-panel-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
let engine: PGlite;
let db: Database;
let userA: string;
let userB: string;
let reader: string;
let workspaceA: string;
let workspaceB: string;
let chainA: string;
let storeA1: string;
let storeA2: string;
let storeB: string;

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
     VALUES ('panel-a@example.test', 'synthetic', 'User A'),
            ('panel-b@example.test', 'synthetic', 'User B'),
            ('panel-reader@example.test', 'synthetic', 'Reader') RETURNING id`,
  );
  [userA, userB, reader] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Panel A'), ('Panel B') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'panel-a'), ($2, 'Workspace B', 'panel-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspaceA, workspaceB] = workspaces.rows.map((workspace) => workspace.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'requester'), ($3, $4, 'requester'), ($5, $2, 'reader')`,
    [userA, workspaceA, userB, workspaceB, reader],
  );
  const chains = await engine.query<{ id: string }>(
    `INSERT INTO chains (workspace_id, chain_code, name)
     VALUES ($1, 'BIL', 'Billa'), ($2, 'TES', 'Tesco') RETURNING id`,
    [workspaceA, workspaceB],
  );
  [chainA] = chains.rows.map((chain) => chain.id);
  const stores = await engine.query<{ id: string }>(
    `INSERT INTO stores (workspace_id, chain_id, store_code, name, city, is_serviceable)
     VALUES ($1, $2, '00123', 'Prodejna Praha', 'Praha', true),
            ($1, $2, '00456', 'Prodejna Brno', 'Brno', false),
            ($3, $4, '00123', 'Cizí prodejna', 'Brno', true) RETURNING id`,
    [workspaceA, chains.rows[0].id, workspaceB, chains.rows[1].id],
  );
  [storeA1, storeA2, storeB] = stores.rows.map((store) => store.id);
});

afterEach(async () => {
  await engine.close();
});

describe("tenant-scoped immutable store panels", () => {
  it("runs migrations 001, 002, and 003 once and records each exactly once", async () => {
    await applyMigrations(db, migrationDirectory);
    const records = await engine.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
    expect(records.rows.map((record) => record.name)).toEqual([
      "001_stage1.sql",
      "002_store_reference_data.sql",
      "003_store_panels.sql",
    ]);
    await expect(engine.query("SELECT id FROM store_panels")).resolves.toBeDefined();
  });

  it("creates revision 1 and preserves frozen member snapshots in revision history", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Praha", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    await engine.query("UPDATE stores SET name = 'Nový název' WHERE id = $1", [storeA1]);
    const updated = await updateStorePanel(db, userA, panel.id, {
      expectedRevision: 1, storeIds: [storeA1, storeA2], acknowledgeUnserviceable: true,
    });

    expect(updated.currentRevision.revisionNo).toBe(2);
    expect(updated.revisionCount).toBe(2);
    const historical = await listStorePanelRevisions(db, userA, panel.id, 2, 5);
    expect(historical.revisions.map((revision) => revision.revisionNo)).toEqual([1]);
    expect(historical.revisions[0].members).toMatchObject([{ storeCode: "00123", name: "Prodejna Praha" }]);
    expect(updated.currentRevision.members).toMatchObject([
      { storeCode: "00123", name: "Nový název" },
      { storeCode: "00456", isServiceable: false },
    ]);
    await expect(engine.query("UPDATE store_panel_revisions SET panel_name = 'mutated' WHERE id = $1", [panel.currentRevisionId])).rejects.toThrow("immutable");
    await expect(engine.query("DELETE FROM store_panel_revisions WHERE id = $1", [panel.currentRevisionId])).rejects.toThrow("immutable");
    await expect(engine.query("UPDATE store_panel_revisions SET panel_name = 'mutated' WHERE id = $1", [updated.currentRevisionId])).rejects.toThrow("immutable");
    await expect(engine.query("DELETE FROM store_panel_revisions WHERE id = $1", [updated.currentRevisionId])).rejects.toThrow("immutable");
    for (const revisionId of [panel.currentRevisionId, updated.currentRevisionId]) {
      await expect(engine.query(
        `INSERT INTO store_panel_revision_stores
           (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
            chain_code, store_name, is_serviceable)
         VALUES ($1, $2, $3, $4, $5, '00456', 'BIL', 'Late member', false)`,
        [revisionId, panel.id, workspaceA, storeA2, chainA],
      )).rejects.toThrow("immutable");
      await expect(engine.query("UPDATE store_panel_revision_stores SET store_name = 'mutated' WHERE panel_revision_id = $1", [revisionId])).rejects.toThrow("immutable");
      await expect(engine.query("DELETE FROM store_panel_revision_stores WHERE panel_revision_id = $1", [revisionId])).rejects.toThrow("immutable");
    }
  });

  it("pages panels in stable order and returns only each current snapshot", async () => {
    const created = await Promise.all(["Charlie", "Alpha", "Bravo"].map((name) => createStorePanel(db, userA, {
      workspaceId: workspaceA, name, storeIds: [storeA1], acknowledgeUnserviceable: false,
    })));
    await updateStorePanel(db, userA, created[0].id, {
      expectedRevision: 1, name: "Charlie v2", acknowledgeUnserviceable: false,
    });

    const firstPage = await listStorePanels(db, userA, workspaceA, { page: 1, pageSize: 2 });
    const secondPage = await listStorePanels(db, userA, workspaceA, { page: 2, pageSize: 2 });
    expect(firstPage.panels.map((panel) => panel.name)).toEqual(["Alpha", "Bravo"]);
    expect(firstPage).toMatchObject({ page: 1, pageSize: 2, hasMore: true });
    expect(firstPage.panels[0]).not.toHaveProperty("revisions");
    expect(secondPage.panels.map((panel) => panel.name)).toEqual(["Charlie v2"]);
    expect(secondPage.panels[0].revisionCount).toBe(2);
    expect(secondPage.hasMore).toBe(false);
    expect(storePanelListQuerySchema.safeParse({ page: 1, pageSize: 101 }).success).toBe(false);
    expect(storePanelListQuerySchema.safeParse({ page: 0, pageSize: 25 }).success).toBe(false);
    expect(storePanelListQuerySchema.safeParse({ page: 1_000_001, pageSize: 25 }).success).toBe(false);
  });

  it("pages frozen older revisions and scopes access to workspace membership, including readers", async () => {
    let panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "History", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    for (let revisionNo = 2; revisionNo <= 7; revisionNo += 1) {
      panel = await updateStorePanel(db, userA, panel.id, {
        expectedRevision: revisionNo - 1,
        name: `History ${revisionNo}`,
        acknowledgeUnserviceable: false,
      });
    }
    await engine.query("UPDATE stores SET name = 'Changed store' WHERE id = $1", [storeA1]);

    const firstPage = await listStorePanelRevisions(db, reader, panel.id, 7, 2);
    const secondPage = await listStorePanelRevisions(db, reader, panel.id, 5, 2);
    expect(firstPage.revisions.map((revision) => revision.revisionNo)).toEqual([6, 5]);
    expect(firstPage.revisions[0].members[0].name).toBe("Prodejna Praha");
    expect(firstPage.hasMore).toBe(true);
    expect(secondPage.revisions.map((revision) => revision.revisionNo)).toEqual([4, 3]);
    expect(secondPage.hasMore).toBe(true);
    await expect(listStorePanelRevisions(db, userB, panel.id, 7, 2)).rejects.toBeInstanceOf(StorePanelAccessError);
    await expect(listStorePanelRevisions(db, userA, "00000000-0000-4000-8000-000000000001", 7, 2))
      .rejects.toBeInstanceOf(StorePanelNotFoundError);
    expect(storePanelRevisionQuerySchema.safeParse({ beforeRevision: 7, limit: 21 }).success).toBe(false);
    expect(storePanelRevisionQuerySchema.safeParse({ beforeRevision: 0, limit: 5 }).success).toBe(false);
    expect(storePanelRevisionQuerySchema.safeParse({ beforeRevision: 2_147_483_648, limit: 5 }).success).toBe(false);
  });

  it("rejects cross-tenant store/revision member links with composite foreign keys", async () => {
    const panelA = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Tenant A", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    const panelB = await createStorePanel(db, userB, {
      workspaceId: workspaceB, name: "Tenant B", storeIds: [storeB], acknowledgeUnserviceable: false,
    });
    await expect(engine.query(
      `INSERT INTO store_panel_revision_stores
         (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
          chain_code, store_name, is_serviceable)
       VALUES ($1, $2, $3, $4, $5, '00123', 'BIL', 'Foreign', true)`,
      [panelA.currentRevisionId, panelA.id, workspaceA, storeB, chainA],
    )).rejects.toThrow();
    await expect(engine.query(
      `INSERT INTO store_panel_revision_stores
         (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
          chain_code, store_name, is_serviceable)
       VALUES ($1, $2, $3, $4, $5, '00123', 'BIL', 'Foreign', true)`,
      [panelB.currentRevisionId, panelA.id, workspaceA, storeA1, chainA],
    )).rejects.toThrow();
  });

  it("rejects stale revisions and duplicate, empty, unknown, or foreign store sets", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Versions", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    await updateStorePanel(db, userA, panel.id, {
      expectedRevision: 1, name: "Versions v2", acknowledgeUnserviceable: false,
    });
    await expect(updateStorePanel(db, userA, panel.id, {
      expectedRevision: 1, name: "Stale", acknowledgeUnserviceable: false,
    }))
      .rejects.toBeInstanceOf(StorePanelConflictError);
    expect(createStorePanelSchema.safeParse({
      workspaceId: workspaceA, name: "Dup", storeIds: [storeA1, storeA1],
    }).success).toBe(false);
    expect(createStorePanelSchema.safeParse({
      workspaceId: workspaceA, name: "Empty", storeIds: [],
    }).success).toBe(false);
    await expect(createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Foreign", storeIds: [storeB], acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelValidationError);
    await expect(createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Unknown", storeIds: ["00000000-0000-4000-8000-000000000001"],
      acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelValidationError);
  });

  it("requires acknowledgment for unserviceable stores and forbids reader mutations", async () => {
    await expect(createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Needs acknowledgment", storeIds: [storeA2],
      acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelValidationError);
    await expect(createStorePanel(db, reader, {
      workspaceId: workspaceA, name: "Reader", storeIds: [storeA1], acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelForbiddenError);
    await expect(listStorePanels(db, reader, workspaceA, { page: 1, pageSize: 25 }))
      .resolves.toMatchObject({ panels: [], hasMore: false });
    await expect(listStorePanels(db, userA, workspaceB, { page: 1, pageSize: 25 }))
      .rejects.toBeInstanceOf(StorePanelAccessError);
  });

  it("reports a workspace-scoped panel name conflict", async () => {
    await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Panel", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    await expect(createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "panel", storeIds: [storeA1], acknowledgeUnserviceable: false,
    })).rejects.toMatchObject({ code: "23505" });
  });
});