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
}, 120_000);

afterEach(async () => {
  await engine.close();
});

describe("tenant-scoped immutable store panels", () => {
  it("runs migrations 001 through 020 once and records each exactly once", async () => {
    await applyMigrations(db, migrationDirectory);
    const records = await engine.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
    expect(records.rows.map((record) => record.name)).toEqual([
      "001_stage1.sql",
      "002_store_reference_data.sql",
      "003_store_panels.sql",
      "004_store_panel_sealing_upgrade.sql",
      "005_promotion_store_snapshots.sql",
      "006_questionnaires.sql",
      "007_promotion_questionnaire_snapshots.sql",
      "008_preserve_promotion_store_snapshots.sql",
      "009_client_approval_workflow.sql",
      "010_agency_acceptance.sql",
      "011_revision_operations.sql",
      "012_versioned_exports.sql",
      "013_status_imports.sql",
      "014_status_observation_corrections.sql",
      "015_status_import_profiles.sql",
      "016_revision_attachments.sql",
      "017_membership_chain_scopes.sql",
      "018_restrict_scoped_chain_deletion.sql",
      "019_reason_catalog_and_issues.sql",
      "020_issue_comments.sql",
      "021_promotion_store_comments.sql",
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

  it("upgrades a legacy 003 schema, seals its history, and allows the next service revision", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Legacy", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });

    await engine.exec(`
      DROP TRIGGER store_panel_revisions_sealed_before_commit ON store_panel_revisions;
      DROP TRIGGER store_panels_current_revision_guard ON store_panels;
      DROP TRIGGER store_panel_revision_stores_immutable ON store_panel_revision_stores;
      DROP TRIGGER store_panel_revisions_immutable ON store_panel_revisions;
      DROP FUNCTION require_sealed_store_panel_revision() CASCADE;
      DROP FUNCTION guard_store_panel_revision_store_mutation() CASCADE;
      DROP FUNCTION guard_store_panel_revision_mutation() CASCADE;
      DROP FUNCTION guard_store_panel_current_revision() CASCADE;
      ALTER TABLE store_panel_revisions DROP COLUMN sealed_at;
      CREATE FUNCTION reject_store_panel_revision_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'store panel revisions are immutable';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER store_panel_revisions_immutable
        BEFORE UPDATE OR DELETE ON store_panel_revisions
        FOR EACH ROW EXECUTE FUNCTION reject_store_panel_revision_mutation();
      CREATE TRIGGER store_panel_revision_stores_immutable
        BEFORE UPDATE OR DELETE ON store_panel_revision_stores
        FOR EACH ROW EXECUTE FUNCTION reject_store_panel_revision_mutation();
      CREATE FUNCTION guard_store_panel_current_revision() RETURNS trigger AS $$
      DECLARE
        old_revision_no integer;
        new_revision_no integer;
      BEGIN
        IF NEW.current_revision_id IS NOT DISTINCT FROM OLD.current_revision_id THEN
          IF NEW.name IS DISTINCT FROM OLD.name THEN
            RAISE EXCEPTION 'store panel name changes require a new revision';
          END IF;
          RETURN NEW;
        END IF;
        IF OLD.current_revision_id IS NULL THEN
          old_revision_no := 0;
        ELSE
          SELECT revision_no INTO old_revision_no FROM store_panel_revisions
           WHERE id = OLD.current_revision_id AND panel_id = OLD.id AND workspace_id = OLD.workspace_id;
        END IF;
        SELECT revision_no INTO new_revision_no FROM store_panel_revisions
         WHERE id = NEW.current_revision_id AND panel_id = NEW.id AND workspace_id = NEW.workspace_id;
        IF new_revision_no IS NULL OR new_revision_no <> old_revision_no + 1 THEN
          RAISE EXCEPTION 'store panel current revision must advance by one';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER store_panels_current_revision_guard
        BEFORE UPDATE OF current_revision_id, name ON store_panels
        FOR EACH ROW EXECUTE FUNCTION guard_store_panel_current_revision();
    `);
    await engine.query("DELETE FROM schema_migrations WHERE name = '004_store_panel_sealing_upgrade.sql'");

    await applyMigrations(db, migrationDirectory);
    const legacyRevision = await engine.query<{ sealedAt: Date; createdAt: Date }>(
      `SELECT sealed_at AS "sealedAt", created_at AS "createdAt"
         FROM store_panel_revisions WHERE id = $1`,
      [panel.currentRevisionId],
    );
    expect(legacyRevision.rows[0].sealedAt).toEqual(legacyRevision.rows[0].createdAt);
    await expect(engine.query(
      `INSERT INTO store_panel_revision_stores
         (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
          chain_code, store_name, is_serviceable)
      VALUES ($1, $2, $3, $4, $5, '00456', 'BIL', 'Late member', false)`,
      [panel.currentRevisionId, panel.id, workspaceA, storeA2, chainA],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "UPDATE store_panel_revisions SET panel_name = 'mutated' WHERE id = $1",
      [panel.currentRevisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "DELETE FROM store_panel_revisions WHERE id = $1",
      [panel.currentRevisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "UPDATE store_panel_revision_stores SET store_name = 'mutated' WHERE panel_revision_id = $1",
      [panel.currentRevisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "DELETE FROM store_panel_revision_stores WHERE panel_revision_id = $1",
      [panel.currentRevisionId],
    )).rejects.toThrow("immutable");

    const next = await updateStorePanel(db, userA, panel.id, {
      expectedRevision: 1, name: "Legacy updated", acknowledgeUnserviceable: false,
    });
    expect(next.currentRevision.revisionNo).toBe(2);
    expect(next.currentRevision.members).toMatchObject([{ storeCode: "00123", name: "Prodejna Praha" }]);
  });

  it("rejects a forged initial panel pointer to sealed revision 2 at commit", async () => {
    const panelId = "00000000-0000-4000-8000-000000000101";
    const revisionId = "00000000-0000-4000-8000-000000000102";
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO store_panels (id, workspace_id, name, current_revision_id, created_by)
       VALUES ($1, $2, 'Forged', $3, $4)`,
      [panelId, workspaceA, revisionId, userA],
    );
    await engine.query(
      `INSERT INTO store_panel_revisions
         (id, panel_id, workspace_id, revision_no, panel_name, created_by)
       VALUES ($1, $2, $3, 2, 'Forged', $4)`,
      [revisionId, panelId, workspaceA, userA],
    );
    await engine.query("UPDATE store_panel_revisions SET sealed_at = now() WHERE id = $1", [revisionId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("start at revision 1");
    await engine.query("ROLLBACK");
    await expect(engine.query("SELECT id FROM store_panels WHERE id = $1", [panelId]))
      .resolves.toMatchObject({ rows: [] });
  });

  it("rejects an initial panel with an orphan sealed revision 2 at commit", async () => {
    const panelId = "00000000-0000-4000-8000-000000000111";
    const revisionOneId = "00000000-0000-4000-8000-000000000112";
    const revisionTwoId = "00000000-0000-4000-8000-000000000113";
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO store_panels (id, workspace_id, name, current_revision_id, created_by)
       VALUES ($1, $2, 'Orphan revision', $3, $4)`,
      [panelId, workspaceA, revisionOneId, userA],
    );
    await engine.query(
      `INSERT INTO store_panel_revisions
         (id, panel_id, workspace_id, revision_no, panel_name, created_by)
       VALUES ($1, $2, $3, 1, 'Orphan revision', $4),
              ($5, $2, $3, 2, 'Orphan revision', $4)`,
      [revisionOneId, panelId, workspaceA, userA, revisionTwoId],
    );
    await engine.query(
      "UPDATE store_panel_revisions SET sealed_at = now() WHERE id IN ($1, $2)",
      [revisionOneId, revisionTwoId],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow("start at revision 1");
    await engine.query("ROLLBACK");
    await expect(engine.query("SELECT id FROM store_panels WHERE id = $1", [panelId]))
      .resolves.toMatchObject({ rows: [] });
  });

  it("rejects sealing a new revision when the panel pointer stays on revision 1", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA, name: "Unpointed revision", storeIds: [storeA1], acknowledgeUnserviceable: false,
    });
    const revisionTwoId = "00000000-0000-4000-8000-000000000121";

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO store_panel_revisions
         (id, panel_id, workspace_id, revision_no, panel_name, created_by)
       VALUES ($1, $2, $3, 2, 'Unpointed revision', $4)`,
      [revisionTwoId, panel.id, workspaceA, userA],
    );
    await engine.query("UPDATE store_panel_revisions SET sealed_at = now() WHERE id = $1", [revisionTwoId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("revision must be current");
    await engine.query("ROLLBACK");

    const persisted = await engine.query<{ id: string; currentRevisionId: string; revisionCount: number }>(
      `SELECT p.current_revision_id AS "currentRevisionId", r.id,
              count(*) OVER ()::integer AS "revisionCount"
         FROM store_panels p
         JOIN store_panel_revisions r ON r.panel_id = p.id
        WHERE p.id = $1
        ORDER BY r.revision_no`,
      [panel.id],
    );
    expect(persisted.rows).toHaveLength(1);
    expect(persisted.rows[0]).toMatchObject({
      id: panel.currentRevisionId,
      currentRevisionId: panel.currentRevisionId,
      revisionCount: 1,
    });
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