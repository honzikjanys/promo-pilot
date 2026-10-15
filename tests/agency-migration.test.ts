import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { createChain, createStore, storeInputSchema } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import { createPromotion, promotionInputSchema } from "@/lib/promotion-service";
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
    await applyMigrations(db, migrationDirectory, migrationNames.slice(0, -1));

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
    const promotion = await createPromotion(db, requester, promotionInputSchema.parse({
      workspaceId: workspace.rows[0].id,
      code: "MIG-001",
      title: "Migration promo",
      productName: "Synthetic product",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
      panelRevisionId: panel.currentRevisionId,
      questionnaire: { mode: "NONE" },
    }));
    const unapprovedPromotion = await createPromotion(db, requester, promotionInputSchema.parse({
      workspaceId: workspace.rows[0].id,
      code: "MIG-002",
      title: "Unapproved migration promo",
      productName: "Synthetic product",
      type: "CDU",
      startDate: "2026-12-01",
      endDate: "2026-12-15",
      panelRevisionId: panel.currentRevisionId,
      questionnaire: { mode: "NONE" },
    }));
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

    await applyMigrations(db, migrationDirectory, [migrationNames.at(-1)!]);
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