import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { createChain, createStore, storeInputSchema } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import { setApprovalPolicy, submitPromotionForApproval } from "@/lib/approval-service";
import { applyMigrations, migrationNames } from "../scripts/migrate";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));

describe("agency migration", () => {
  let engine: PGlite | undefined;

  afterEach(async () => {
    await engine?.close();
  });

  it("backfills one NOT_SENT row and initial system history for already-approved revisions", async () => {
    engine = new PGlite();
    const queryable: Queryable = {
      query: async <Row>(text: string, values: readonly unknown[] = []) => {
        if (values.length === 0 && text.split(";").filter((statement) => statement.trim()).length > 1) {
          await engine!.exec(text);
          return { rows: [] as Row[] };
        }
        const result = await engine!.query<Row>(text, [...values]);
        return { rows: result.rows };
      },
    };
    const db: Database = {
      ...queryable,
      connect: async () => ({ query: queryable.query.bind(queryable), release: () => undefined }),
    };
    await applyMigrations(db, migrationDirectory, migrationNames.filter((name) => name < "010"));

    const users = await engine.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name)
       VALUES ('migration-owner@example.test', 'synthetic', 'Zadavatel'),
              ('migration-approver@example.test', 'synthetic', 'Schvalovatel') RETURNING id`,
    );
    const [requester, approver] = users.rows.map((user) => user.id);
    const organization = await engine.query<{ id: string }>(
      "INSERT INTO organizations (name) VALUES ('Migration agency client') RETURNING id",
    );
    const workspace = await engine.query<{ id: string }>(
      `INSERT INTO client_workspaces (organization_id, name, slug)
       VALUES ($1, 'Klient migrace', 'agency-migration') RETURNING id`, [organization.rows[0].id],
    );
    await engine.query(
      `INSERT INTO memberships (user_id, workspace_id, role)
       VALUES ($1, $3, 'client_admin'), ($2, $3, 'approver')`, [requester, approver, workspace.rows[0].id],
    );
    const chain = await createChain(db, requester, {
      workspaceId: workspace.rows[0].id,
      code: "MIG",
      name: "Migration chain",
    });
    const store = await createStore(db, requester, storeInputSchema.parse({
      workspaceId: workspace.rows[0].id,
      chainId: chain.id,
      storeCode: "001",
      name: "Migration store",
      city: "Praha",
    }));
    const panel = await createStorePanel(db, requester, {
      workspaceId: workspace.rows[0].id,
      name: "Migration panel",
      storeIds: [store.id],
      acknowledgeUnserviceable: false,
    });
    async function createLegacyPromotion(code: string, title: string, includePanel: boolean) {
      const created = await engine!.query<{ id: string }>(
        `INSERT INTO promotions (workspace_id, promotion_code, created_by)
         VALUES ($1, $2, $3) RETURNING id`,
        [workspace.rows[0].id, code, requester],
      );
      const promotionId = created.rows[0].id;
      await engine!.query("BEGIN");
      const revision = await engine!.query<{ id: string }>(
        `INSERT INTO promotion_revisions
           (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
            start_date, end_date, snapshot, content_hash, created_by, panel_id,
            panel_revision_id, store_snapshot_sealed, questionnaire_mode)
         VALUES ($1, $2, 1, $3, 'Synthetic product', 'CDU', '2026-11-02', '2026-11-15',
                 '{}'::jsonb, repeat('a', 64), $4, $5, $6, $7, 'NONE') RETURNING id`,
        [promotionId, workspace.rows[0].id, title, requester,
          includePanel ? panel.id : null, includePanel ? panel.currentRevisionId : null, !includePanel],
      );
      if (includePanel) {
        await engine!.query(
          `INSERT INTO promotion_revision_stores
             (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
              source_panel_revision_id, store_id, store_code, chain_id, chain_code,
              name, street, city, is_active, is_serviceable)
           SELECT member.workspace_id, $1, $2, member.panel_id, member.panel_revision_id,
                  member.store_id, member.store_code, member.chain_id, member.chain_code,
                  member.store_name, member.street, member.city, store.is_active, member.is_serviceable
             FROM store_panel_revision_stores member
             JOIN stores store ON store.id = member.store_id AND store.workspace_id = member.workspace_id
            WHERE member.panel_revision_id = $3`,
          [promotionId, revision.rows[0].id, panel.currentRevisionId],
        );
        await engine!.query(
          "UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1",
          [revision.rows[0].id],
        );
      }
      await engine!.query(
        "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
        [revision.rows[0].id, promotionId],
      );
      await engine!.query("COMMIT");
      return { id: promotionId, revisionId: revision.rows[0].id };
    }
    const promotion = await createLegacyPromotion("MIG-001", "Migration promo", true);
    const unapprovedPromotion = await createLegacyPromotion("MIG-002", "Unapproved migration promo", false);
    await setApprovalPolicy(db, requester, workspace.rows[0].id, {
      promotionType: "CDU",
      chainIds: [chain.id],
      steps: [{ decisionMode: "ANY", approverUserIds: [approver] }],
    });
    const request = await submitPromotionForApproval(db, requester, promotion.id, 1);
    await engine.query(
      `UPDATE approval_request_steps SET status = 'COMPLETED' WHERE request_id = $1`, [request.requestId],
    );
    await engine.query(
      `UPDATE approval_requests SET status = 'APPROVED', version = version + 1, closed_at = now()
        WHERE id = $1`, [request.requestId],
    );

    await engine.query("BEGIN");
    const legacyRevision = await engine.query<{ id: string }>(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, schema_version, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, workflow_state, created_by,
          panel_id, panel_revision_id, store_snapshot_sealed, questionnaire_mode,
          questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
          questionnaire_schema_version, questionnaire_content_hash)
       SELECT gen_random_uuid(), promotion_id, workspace_id, 2, schema_version, title, product_name,
              promotion_type, start_date, end_date, snapshot, content_hash, workflow_state, created_by,
              NULL, NULL, true, questionnaire_mode, questionnaire_template_id,
              questionnaire_template_version_id, questionnaire_snapshot, questionnaire_schema_version,
              questionnaire_content_hash
         FROM promotion_revisions WHERE id = $1 RETURNING id`,
      [unapprovedPromotion.revisionId],
    );
    await engine.query(
      "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
      [legacyRevision.rows[0].id, unapprovedPromotion.id],
    );
    await engine.query("COMMIT");
    const snapshotsBeforeMigration = await engine.query<{ id: string; snapshot: unknown }>(
      "SELECT id, snapshot FROM promotion_revisions WHERE promotion_id = $1 ORDER BY revision_no",
      [unapprovedPromotion.id],
    );

    await applyMigrations(db, migrationDirectory, ["010_agency_acceptance.sql"]);
    await engine.query("UPDATE stores SET is_active = NOT is_active WHERE id = $1", [store.id]);
    const panelRevisionBeforeMigration = await engine.query<{
      id: string;
      snapshot: unknown;
      contentHash: string;
    }>(
      `SELECT id, snapshot, content_hash AS "contentHash"
         FROM promotion_revisions WHERE id = $1`, [promotion.revisionId],
    );
    const panelStoresBeforeMigration = await engine.query<{
      workspaceId: string;
      promotionId: string;
      promotionRevisionId: string;
      sourcePanelId: string;
      sourcePanelRevisionId: string;
      storeId: string;
      storeCode: string;
      chainId: string;
      chainCode: string;
      name: string;
      street: string | null;
      city: string | null;
      isActive: boolean;
      isServiceable: boolean;
    }>(
      `SELECT workspace_id AS "workspaceId", promotion_id AS "promotionId",
              promotion_revision_id AS "promotionRevisionId", source_panel_id AS "sourcePanelId",
              source_panel_revision_id AS "sourcePanelRevisionId", store_id AS "storeId",
              store_code AS "storeCode", chain_id AS "chainId", chain_code AS "chainCode",
              name, street, city, is_active AS "isActive", is_serviceable AS "isServiceable"
         FROM promotion_revision_stores WHERE promotion_revision_id = $1 ORDER BY store_id`,
      [promotion.revisionId],
    );
    expect(panelStoresBeforeMigration.rows[0]?.isActive).toBe(true);
    await applyMigrations(db, migrationDirectory, ["011_revision_operations.sql"]);
    await expect(engine.query<{ revisionNo: number; revisionOperation: string; changeReason: string | null }>(
      `SELECT revision_no AS "revisionNo", revision_operation AS "revisionOperation", change_reason AS "changeReason"
         FROM promotion_revisions WHERE promotion_id = $1 ORDER BY revision_no`, [unapprovedPromotion.id],
    )).resolves.toMatchObject({ rows: [
      { revisionNo: 1, revisionOperation: "CREATE", changeReason: null },
      { revisionNo: 2, revisionOperation: "CHANGE", changeReason: null },
    ] });
    await expect(engine.query<{ id: string; snapshot: unknown }>(
      "SELECT id, snapshot FROM promotion_revisions WHERE promotion_id = $1 ORDER BY revision_no",
      [unapprovedPromotion.id],
    )).resolves.toMatchObject({ rows: snapshotsBeforeMigration.rows });
    await expect(engine.query(
      `SELECT id, snapshot, content_hash AS "contentHash"
         FROM promotion_revisions WHERE id = $1`, [promotion.revisionId],
    )).resolves.toEqual(panelRevisionBeforeMigration);
    await expect(engine.query<{ revisionOperation: string }>(
      `SELECT revision_operation AS "revisionOperation"
         FROM promotion_revisions WHERE id = $1`, [promotion.revisionId],
    )).resolves.toMatchObject({ rows: [{ revisionOperation: "CREATE" }] });
    await expect(engine.query(
      `SELECT workspace_id AS "workspaceId", promotion_id AS "promotionId",
              promotion_revision_id AS "promotionRevisionId", source_panel_id AS "sourcePanelId",
              source_panel_revision_id AS "sourcePanelRevisionId", store_id AS "storeId",
              store_code AS "storeCode", chain_id AS "chainId", chain_code AS "chainCode",
              name, street, city, is_active AS "isActive", is_serviceable AS "isServiceable"
         FROM promotion_revision_stores WHERE promotion_revision_id = $1 ORDER BY store_id`,
      [promotion.revisionId],
    )).resolves.toEqual(panelStoresBeforeMigration);
    const changedPanel = await createStorePanel(db, requester, {
      workspaceId: workspace.rows[0].id,
      name: "Changed panel after migration",
      storeIds: [store.id],
      acknowledgeUnserviceable: false,
    });
    await engine.query("BEGIN");
    try {
      const changedRevision = await engine.query<{ id: string }>(
        `INSERT INTO promotion_revisions
           (promotion_id, workspace_id, revision_no, schema_version, title, product_name,
            promotion_type, start_date, end_date, snapshot, content_hash, created_by, panel_id,
            panel_revision_id, store_snapshot_sealed, questionnaire_mode,
            questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
            questionnaire_schema_version, questionnaire_content_hash, revision_operation, change_reason)
         SELECT promotion_id, workspace_id, 2, schema_version, title, product_name,
                promotion_type, start_date, end_date, snapshot, content_hash, created_by, $2,
                $3, false, questionnaire_mode, questionnaire_template_id,
                questionnaire_template_version_id, questionnaire_snapshot,
                questionnaire_schema_version, questionnaire_content_hash, 'CHANGE',
                'Validace změny po migraci.'
           FROM promotion_revisions WHERE id = $1 RETURNING id`,
        [promotion.revisionId, changedPanel.id, changedPanel.currentRevisionId],
      );
      await engine.query(
        `INSERT INTO promotion_revision_stores
           (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
            source_panel_revision_id, store_id, store_code, chain_id, chain_code,
            name, street, city, is_active, is_serviceable)
         SELECT workspace_id, $2, $1, panel_id, panel_revision_id,
                store_id, store_code, chain_id, chain_code, store_name, street, city,
                true, is_serviceable
           FROM store_panel_revision_stores
          WHERE panel_revision_id = $3`,
        [changedRevision.rows[0].id, promotion.id, changedPanel.currentRevisionId],
      );
      await engine.query(
        "UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1",
        [changedRevision.rows[0].id],
      );
      await expect(engine.query("SET CONSTRAINTS promotion_revisions_sealed_before_commit IMMEDIATE"))
        .rejects.toThrow("promotion revision store snapshot is_active differs from the current store state");
    } finally {
      await engine.query("ROLLBACK");
    }
    await expect(engine.query(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, schema_version, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by,
          revision_operation, change_reason)
      SELECT gen_random_uuid(), promotion_id, workspace_id, 3, schema_version, title, product_name,
        promotion_type, start_date, end_date, snapshot, content_hash, created_by, 'CHANGE', NULL
         FROM promotion_revisions WHERE id = $1`,
      [unapprovedPromotion.revisionId],
    )).rejects.toThrow("promotion changes require a meaningful bounded reason");
    await applyMigrations(db, migrationDirectory, ["012_versioned_exports.sql"]);
    await expect(engine.query<{ profileKey: string; verified: boolean; available: boolean; generatable: boolean }>(
      `SELECT profile.profile_key AS "profileKey", version.verified, version.available, version.generatable
         FROM export_profiles profile
         JOIN export_profile_versions version ON version.profile_id = profile.id
        ORDER BY profile.profile_key`,
    )).resolves.toMatchObject({ rows: [
      { profileKey: "PROMOPILOT_CANONICAL", verified: true, available: true, generatable: true },
      { profileKey: "REFERENCE_PROMOPLAN_UNVERIFIED", verified: false, available: false, generatable: false },
    ] });
    await applyMigrations(db, migrationDirectory, ["012_versioned_exports.sql"]);
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM export_profile_versions",
    )).resolves.toMatchObject({ rows: [{ count: 2 }] });
    await expect(engine.query(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, schema_version, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by,
          revision_operation, change_reason)
      SELECT gen_random_uuid(), promotion_id, workspace_id, 1, schema_version, title, product_name,
              promotion_type, start_date, end_date, snapshot, content_hash, created_by,
              'CREATE', 'Forged reason on CREATE'
         FROM promotion_revisions WHERE id = $1`,
      [unapprovedPromotion.revisionId],
    )).rejects.toThrow("CREATE revisions must not carry a change reason");
    await expect(engine.query(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, schema_version, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by,
          revision_operation, change_reason)
       SELECT gen_random_uuid(), promotion_id, workspace_id, 3, schema_version, title, product_name,
              promotion_type, start_date, end_date, snapshot, content_hash, created_by, 'CANCEL', NULL
         FROM promotion_revisions WHERE id = $1`,
      [unapprovedPromotion.revisionId],
    )).rejects.toThrow("promotion changes require a meaningful bounded reason");
    await expect(engine.query(
      "UPDATE promotion_revisions SET revision_operation = 'CHANGE' WHERE id = $1",
      [promotion.revisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "UPDATE promotion_revisions SET change_reason = 'Forged reason' WHERE id = $1",
      [promotion.revisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query<{ status: string; version: number }>(
      `SELECT status, version FROM agency_acceptances WHERE revision_id = $1`, [request.revisionId],
    )).resolves.toMatchObject({ rows: [{ status: "NOT_SENT", version: 1 }] });
    await expect(engine.query<{ toStatus: string; actorRole: string }>(
      `SELECT to_status AS "toStatus", actor_role AS "actorRole"
         FROM agency_acceptance_events WHERE acceptance_id = (
           SELECT id FROM agency_acceptances WHERE revision_id = $1
         )`, [request.revisionId],
    )).resolves.toMatchObject({ rows: [{ toStatus: "NOT_SENT", actorRole: "SYSTEM" }] });
      await expect(engine.query(
        `INSERT INTO agency_acceptances (workspace_id, promotion_id, revision_id, status)
         VALUES ($1, $2, $3, 'ACCEPTED')`,
        [workspace.rows[0].id, promotion.id, request.revisionId],
      )).rejects.toThrow("starts at NOT_SENT");
      await expect(engine.query(
        `INSERT INTO agency_acceptances (workspace_id, promotion_id, revision_id)
         VALUES ($1, $2, $3)`,
        [workspace.rows[0].id, unapprovedPromotion.id, unapprovedPromotion.revisionId],
      )).rejects.toThrow("approved exact revision");
      await expect(engine.query(
        "UPDATE promotions SET accepted_revision_id = $1 WHERE id = $2",
        [unapprovedPromotion.revisionId, unapprovedPromotion.id],
      )).rejects.toThrow("exact approved agency acceptance");
  }, 30_000);
});