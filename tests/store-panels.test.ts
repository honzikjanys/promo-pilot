import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  createStorePanel,
  createStorePanelSchema,
  listStorePanels,
  StorePanelAccessError,
  StorePanelConflictError,
  StorePanelForbiddenError,
  StorePanelValidationError,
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
    expect(updated.revisions.map((revision) => revision.revisionNo)).toEqual([2, 1]);
    expect(updated.revisions[1].members).toMatchObject([{ storeCode: "00123", name: "Prodejna Praha" }]);
    expect(updated.currentRevision.members).toMatchObject([
      { storeCode: "00123", name: "Nový název" },
      { storeCode: "00456", isServiceable: false },
    ]);
    await expect(engine.query("UPDATE store_panel_revisions SET panel_name = 'mutated' WHERE id = $1", [panel.currentRevisionId])).rejects.toThrow("immutable");
    await expect(engine.query("DELETE FROM store_panel_revision_stores WHERE panel_revision_id = $1", [panel.currentRevisionId])).rejects.toThrow("immutable");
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
    await expect(listStorePanels(db, reader, workspaceA)).resolves.toEqual([]);
    await expect(listStorePanels(db, userA, workspaceB)).rejects.toBeInstanceOf(StorePanelAccessError);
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