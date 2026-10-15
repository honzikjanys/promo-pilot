import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  appendPromotionDraftRevision,
  createPromotion,
  getPromotion,
  listPromotionRevisions,
  PromotionConflictError,
  PromotionForbiddenError,
  PromotionValidationError,
  promotionInputSchema,
  promotionRevisionListQuerySchema,
  promotionRevisionInputSchema,
  WorkspaceAccessError,
} from "@/lib/promotion-service";
import { createStorePanel, updateStorePanel } from "@/lib/store-panel-service";
import {
  createQuestionnaire,
  publishQuestionnaireVersion,
  questionnaireDefinitionSchema,
  updateQuestionnaireVersion,
} from "@/lib/questionnaire-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
let engine: PGlite;
let db: Database;
let userA: string;
let userB: string;
let readerA: string;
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
     VALUES ('snapshot-a@example.test', 'synthetic', 'User A'),
            ('snapshot-b@example.test', 'synthetic', 'User B'),
            ('snapshot-reader@example.test', 'synthetic', 'Reader A') RETURNING id`,
  );
  [userA, userB, readerA] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Snapshot A'), ('Snapshot B') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'snapshot-a'), ($2, 'Workspace B', 'snapshot-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspaceA, workspaceB] = workspaces.rows.map((workspace) => workspace.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
    VALUES ($1, $2, 'requester'), ($3, $4, 'requester'), ($5, $2, 'reader')`,
      [userA, workspaceA, userB, workspaceB, readerA],
  );
  const chains = await engine.query<{ id: string }>(
    `INSERT INTO chains (workspace_id, chain_code, name)
     VALUES ($1, 'BIL', 'Billa'), ($2, 'TES', 'Tesco') RETURNING id`,
    [workspaceA, workspaceB],
  );
  [chainA] = chains.rows.map((chain) => chain.id);
  const stores = await engine.query<{ id: string }>(
    `INSERT INTO stores (workspace_id, chain_id, store_code, name, street, city, is_active, is_serviceable)
     VALUES ($1, $2, '00123', 'Prodejna Praha', 'Česká', 'Praha', true, true),
            ($1, $2, '00456', 'Prodejna Brno', 'Moravská', 'Brno', false, false),
            ($3, $4, '00123', 'Cizí prodejna', 'Jiná', 'Brno', true, true) RETURNING id`,
    [workspaceA, chains.rows[0].id, workspaceB, chains.rows[1].id],
  );
  [storeA1, storeA2, storeB] = stores.rows.map((store) => store.id);
});

afterEach(async () => {
  await engine.close();
});

function promotionInput(workspaceId: string, code: string, overrides: Record<string, unknown> = {}) {
  return promotionInputSchema.parse({
    workspaceId,
    code,
    title: "Podzimní káva",
    productName: "Káva 250 g",
    type: "CDU",
    startDate: "2026-11-02",
    endDate: "2026-11-15",
    ...overrides,
  });
}

async function insertLegacyPromotionRevision(workspaceId: string, userId: string, code: string) {
  const promotion = await engine.query<{ id: string }>(
    `INSERT INTO promotions (workspace_id, promotion_code, created_by)
     VALUES ($1, $2, $3) RETURNING id`,
    [workspaceId, code, userId],
  );
  const revision = await engine.query<{ id: string; store_snapshot_sealed: boolean }>(
    `INSERT INTO promotion_revisions
       (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
      start_date, end_date, snapshot, content_hash, created_by, revision_operation)
     VALUES ($1, $2, 1, 'Legacy', 'Legacy product', 'CDU', '2026-11-02', '2026-11-15',
           '{"schemaVersion":1}', repeat('a', 64), $3, 'CREATE')
     RETURNING id, store_snapshot_sealed`,
    [promotion.rows[0].id, workspaceId, userId],
  );
  return { promotionId: promotion.rows[0].id, revision: revision.rows[0] };
}

describe("immutable promotion store snapshots", () => {
  it("appends a draft revision while preserving the previous revision and exact selections", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Append panel",
      storeIds: [storeA1],
      acknowledgeUnserviceable: false,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "APPEND-001", {
      panelRevisionId: panel.currentRevisionId,
      revisionOperation: "CANCEL",
    }));
    expect(created).toMatchObject({ revisionOperation: "CREATE", changeReason: null });
    expect(promotionRevisionInputSchema.safeParse({
      expectedVersion: 1,
      title: "Změna bez důvodu",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
    }).success).toBe(false);
    expect(promotionRevisionInputSchema.safeParse({
      expectedVersion: 1,
      changeReason: "Upravit přesný materiální požadavek.",
      revisionOperation: "CANCEL",
      title: "Forge operation",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
    }).success).toBe(false);
    await engine.query("UPDATE stores SET is_active = false WHERE id = $1", [storeA1]);
    const previous = (await engine.query(
      `SELECT title, snapshot, content_hash, panel_revision_id, questionnaire_mode
         FROM promotion_revisions WHERE id = $1`,
      [created.revisionId],
    )).rows[0];

    const revised = await appendPromotionDraftRevision(db, userA, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Aktualizace termínu a panelu.",
        title: "Podzimní káva upravená",
        productName: "Káva 250 g",
        type: "CDU",
        startDate: "2026-11-03",
        endDate: "2026-11-16",
      }));

    expect(revised).toMatchObject({
      revisionNo: 2,
      title: "Podzimní káva upravená",
      revisionOperation: "CHANGE",
      changeReason: "Aktualizace termínu a panelu.",
    });
    await expect(engine.query(
      `SELECT title, snapshot, content_hash, panel_revision_id, questionnaire_mode
         FROM promotion_revisions WHERE id = $1`,
      [created.revisionId],
    )).resolves.toMatchObject({ rows: [previous] });
    const revisions = await engine.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM promotion_revisions WHERE promotion_id = $1",
      [created.id],
    );
    expect(revisions.rows[0].count).toBe(2);
    const current = await getPromotion(db, userA, created.id);
    expect(current).toMatchObject({
      revisionId: revised.revisionId,
      revisionNo: 2,
      panelRevisionId: panel.currentRevisionId,
      questionnaireMode: "UNCONFIGURED",
      storeSnapshot: [{ storeId: storeA1, storeCode: "00123", name: "Prodejna Praha", isActive: true }],
    });
  });

  it("rejects stale concurrent submissions and leaves the winning revision current", async () => {
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "APPEND-002"));
    const input = promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Úprava názvu a termínu.",
      title: "První změna",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
    });
    const first = await appendPromotionDraftRevision(db, userA, created.id, input);
    await expect(appendPromotionDraftRevision(db, userA, created.id, input))
      .rejects.toMatchObject({
        currentRevisionId: first.revisionId,
        currentRevisionNo: 2,
      } satisfies Partial<PromotionConflictError>);
    const current = await getPromotion(db, userA, created.id);
    expect(current?.revisionId).toBe(first.revisionId);
    await expect(engine.query(
      "SELECT count(*)::integer AS count FROM promotion_revisions WHERE promotion_id = $1",
      [created.id],
    )).resolves.toMatchObject({ rows: [{ count: 2 }] });
  });

  it("returns authorized, paginated history with adjacent revision and store diffs", async () => {
    expect(promotionRevisionListQuerySchema.safeParse({ page: "0", pageSize: "101" }).success).toBe(false);
    expect(promotionRevisionListQuerySchema.safeParse({ page: "9007199254740992", pageSize: "10" }).success).toBe(false);
    const firstPanel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "První panel",
      storeIds: [storeA1],
      acknowledgeUnserviceable: false,
    });
    const secondPanel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Druhý panel",
      storeIds: [storeA2],
      acknowledgeUnserviceable: true,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "HISTORY-001", {
      panelRevisionId: firstPanel.currentRevisionId,
      questionnaire: { mode: "NONE" },
    }));
    const second = await appendPromotionDraftRevision(db, userA, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Změna názvu, rozsahu a dotazníku.",
        title: "Změněný název",
        productName: "Káva 500 g",
        type: "Letakova akce",
        startDate: "2026-11-03",
        endDate: "2026-11-20",
        panelRevisionId: secondPanel.currentRevisionId,
        acknowledgeUnserviceable: true,
        questionnaire: { mode: "AUTO" },
      }));
    const third = await appendPromotionDraftRevision(db, userA, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 2,
        changeReason: "Doplnění údajů do nového návrhu.",
        title: "Třetí revize",
        productName: "Káva 500 g",
        type: "Letakova akce",
        startDate: "2026-11-03",
        endDate: "2026-11-20",
      }));

    await expect(listPromotionRevisions(db, userB, created.id, { page: 1, pageSize: 10 }))
      .resolves.toBeNull();
    const firstPage = await listPromotionRevisions(db, userA, created.id, { page: 1, pageSize: 2 });
    expect(firstPage).toMatchObject({
      page: 1,
      pageSize: 2,
      total: 3,
      hasMore: true,
      revisions: [
        { id: third.revisionId, revisionNo: 3 },
        {
          id: second.revisionId,
          revisionNo: 2,
          diff: {
            changes: expect.arrayContaining([
              expect.objectContaining({ field: "title" }),
              expect.objectContaining({ field: "productName" }),
              expect.objectContaining({ field: "type" }),
              expect.objectContaining({ field: "startDate" }),
              expect.objectContaining({ field: "endDate" }),
              expect.objectContaining({ field: "panel", before: "První panel · revize 1", after: "Druhý panel · revize 1" }),
              expect.objectContaining({ field: "questionnaire", before: "Bez dotazníku", after: "Nenakonfigurováno" }),
            ]),
            stores: {
              addedCount: 1,
              removedCount: 1,
              added: [{ chainCode: "BIL", storeCode: "00456" }],
              removed: [{ chainCode: "BIL", storeCode: "00123" }],
            },
          },
        },
      ],
    });
    const lastPage = await listPromotionRevisions(db, userA, created.id, { page: 2, pageSize: 2 });
    expect(lastPage).toMatchObject({
      page: 2,
      hasMore: false,
      revisions: [{ revisionNo: 1, diff: null }],
    });
  });

  it("distinguishes different questionnaire templates with the same display name and version", async () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Stejný název dotazníku",
      questions: [{ id: randomUUID(), type: "text", label: "Poznámka", required: false }],
    });
    await engine.query(
      "UPDATE memberships SET role = 'client_admin' WHERE user_id = $1 AND workspace_id = $2",
      [userA, workspaceA],
    );
    async function createTemplate(templateKey: string) {
      const created = await createQuestionnaire(db, userA, {
        workspaceId: workspaceA,
        key: templateKey,
        name: "Stejný název",
        definition,
      });
      await updateQuestionnaireVersion(db, userA, created.versionId, {
        expectedVersion: 1,
        definition,
      });
      await publishQuestionnaireVersion(db, userA, created.versionId, 2);
      return created.versionId;
    }

    const firstVersionId = await createTemplate("same-name-first");
    const secondVersionId = await createTemplate("same-name-second");
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "HISTORY-QUESTIONNAIRE", {
      questionnaire: { mode: "TEMPLATE", templateVersionId: firstVersionId },
    }));
    await appendPromotionDraftRevision(db, userA, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Změna použité dotazníkové šablony.",
        title: "Podzimní káva",
        productName: "Káva 250 g",
        type: "CDU",
        startDate: "2026-11-02",
        endDate: "2026-11-15",
        questionnaire: { mode: "TEMPLATE", templateVersionId: secondVersionId },
      }));

    const history = await listPromotionRevisions(db, userA, created.id, { page: 1, pageSize: 10 });
    expect(history?.revisions[0].diff?.changes).toContainEqual({
      field: "questionnaire",
      label: "Dotazník",
      before: "Stejný název · klient / same-name-first · verze 1",
      after: "Stejný název · klient / same-name-second · verze 1",
    });
  });

  it("freezes a newly selected panel revision when the edit explicitly changes the selection", async () => {
    const originalPanel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Original panel",
      storeIds: [storeA1],
      acknowledgeUnserviceable: false,
    });
    const selectedPanel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Selected panel",
      storeIds: [storeA2],
      acknowledgeUnserviceable: true,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "APPEND-005", {
      panelRevisionId: originalPanel.currentRevisionId,
    }));
    const revised = await appendPromotionDraftRevision(db, userA, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Změna vybraného panelu prodejen.",
        title: "Změněný panel",
        productName: "Káva 250 g",
        type: "CDU",
        startDate: "2026-11-02",
        endDate: "2026-11-15",
        panelRevisionId: selectedPanel.currentRevisionId,
        acknowledgeUnserviceable: true,
      }));

    expect(revised.revisionNo).toBe(2);
    await expect(getPromotion(db, userA, created.id)).resolves.toMatchObject({
      panelRevisionId: selectedPanel.currentRevisionId,
      storeSnapshot: [{ storeId: storeA2, storeCode: "00456", isServiceable: false }],
    });
    await expect(engine.query(
      "SELECT panel_revision_id FROM promotion_revisions WHERE id = $1",
      [created.revisionId],
    )).resolves.toMatchObject({ rows: [{ panel_revision_id: originalPanel.currentRevisionId }] });
  });

  it("denies reader and cross-workspace draft edits", async () => {
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "APPEND-003"));
    const input = promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Pokus o nepovolenou změnu.",
      title: "Nepovolená změna",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
    });
    await expect(appendPromotionDraftRevision(db, readerA, created.id, input))
      .rejects.toBeInstanceOf(PromotionForbiddenError);
    await expect(appendPromotionDraftRevision(db, userB, created.id, input))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(engine.query(
      "SELECT count(*)::integer AS count FROM promotion_revisions WHERE promotion_id = $1",
      [created.id],
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });

  it("rolls back an invalid panel selection without creating a revision", async () => {
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "APPEND-004"));
    const input = promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Kontrola výběru panelu.",
      title: "Neplatný výběr",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
      panelRevisionId: randomUUID(),
    });
    await expect(appendPromotionDraftRevision(db, userA, created.id, input))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(engine.query(
      `SELECT p.current_revision_id AS "currentRevisionId",
              count(r.id)::integer AS count
         FROM promotions p JOIN promotion_revisions r ON r.promotion_id = p.id
        WHERE p.id = $1 GROUP BY p.current_revision_id`,
      [created.id],
    )).resolves.toMatchObject({ rows: [{ currentRevisionId: created.revisionId, count: 1 }] });
  });

  it("captures exact panel members and the action-time active flag in JSON and normalized rows", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Praha + Brno",
      storeIds: [storeA1, storeA2],
      acknowledgeUnserviceable: true,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "SNAP-001", {
      panelRevisionId: panel.currentRevisionId,
      acknowledgeUnserviceable: true,
    }));

    const snapshot = await engine.query<{
      panel_id: string;
      panel_revision_id: string;
      store_snapshot_sealed: boolean;
      snapshot: { panel: { panelId: string; panelRevisionId: string }; stores: { storeCode: string; isActive: boolean }[] };
    }>(
      `SELECT panel_id, panel_revision_id, store_snapshot_sealed, snapshot
         FROM promotion_revisions WHERE id = $1`,
      [created.revisionId],
    );
    expect(snapshot.rows[0]).toMatchObject({
      panel_id: panel.id,
      panel_revision_id: panel.currentRevisionId,
      store_snapshot_sealed: true,
    });
    expect(snapshot.rows[0].snapshot.panel).toMatchObject({
      panelId: panel.id,
      panelRevisionId: panel.currentRevisionId,
      revisionNo: 1,
    });
    expect(snapshot.rows[0].snapshot.stores).toMatchObject([
      { storeCode: "00123", isActive: true, isServiceable: true },
      { storeCode: "00456", isActive: false, isServiceable: false },
    ]);
    const details = await getPromotion(db, userA, created.id);
    expect(details).toMatchObject({
      panelRevisionId: panel.currentRevisionId,
      panelName: "Praha + Brno",
      panelRevisionNo: 1,
      storeSnapshot: [
        { storeCode: "00123", isActive: true, isServiceable: true },
        { storeCode: "00456", isActive: false, isServiceable: false },
      ],
    });
    expect(details?.storeSnapshot.map((store) => store.storeId)).toEqual([storeA1, storeA2]);
  });

  it("keeps a promotion snapshot unchanged after its source panel and store change", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Původní panel",
      storeIds: [storeA1],
      acknowledgeUnserviceable: false,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "SNAP-002", {
      panelRevisionId: panel.currentRevisionId,
    }));
    await engine.query(
      "UPDATE stores SET name = 'Nový název', is_active = false WHERE id = $1",
      [storeA1],
    );
    const changedPanel = await updateStorePanel(db, userA, panel.id, {
      expectedRevision: 1,
      name: "Upravený panel",
      storeIds: [storeA1, storeA2],
      acknowledgeUnserviceable: true,
    });

    const details = await getPromotion(db, userA, created.id);
    expect(changedPanel.currentRevision.revisionNo).toBe(2);
    expect(details?.panelRevisionId).toBe(panel.currentRevisionId);
    expect(details?.panelName).toBe("Původní panel");
    expect(details?.storeSnapshot).toMatchObject([{
      storeId: storeA1,
      storeCode: "00123",
      name: "Prodejna Praha",
      isActive: true,
    }]);
  });

  it("rejects a foreign panel revision without disclosing its existence", async () => {
    const foreignPanel = await createStorePanel(db, userB, {
      workspaceId: workspaceB,
      name: "Tenant B",
      storeIds: [storeB],
      acknowledgeUnserviceable: false,
    });
    await expect(createPromotion(db, userA, promotionInput(workspaceA, "SNAP-003", {
      panelRevisionId: foreignPanel.currentRevisionId,
    }))).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(engine.query(
      "SELECT id FROM promotions WHERE workspace_id = $1 AND promotion_code = 'SNAP-003'",
      [workspaceA],
    )).resolves.toMatchObject({ rows: [] });
  });

  it("requires explicit acknowledgment for an unserviceable panel member", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Neservisované",
      storeIds: [storeA2],
      acknowledgeUnserviceable: true,
    });
    const input = promotionInput(workspaceA, "SNAP-004", { panelRevisionId: panel.currentRevisionId });
    const error = await createPromotion(db, userA, input).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PromotionValidationError);
    expect(error).toMatchObject({
      message: "Potvrďte, že chcete do akce zahrnout neservisovatelné prodejny.",
    });
    await expect(createPromotion(db, userA, {
      ...input,
      acknowledgeUnserviceable: true,
    })).resolves.toMatchObject({ code: "SNAP-004" });
  });

  it("blocks child inserts after sealing and blocks all snapshot row updates/deletes", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Immutable",
      storeIds: [storeA1],
      acknowledgeUnserviceable: false,
    });
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "SNAP-005", {
      panelRevisionId: panel.currentRevisionId,
    }));
    const revisionStore = (await engine.query<{ promotionId: string; promotionRevisionId: string; sourcePanelId: string; sourcePanelRevisionId: string }>(
      `SELECT promotion_id AS "promotionId", promotion_revision_id AS "promotionRevisionId",
              source_panel_id AS "sourcePanelId", source_panel_revision_id AS "sourcePanelRevisionId"
         FROM promotion_revision_stores WHERE promotion_revision_id = $1`,
      [created.revisionId],
    )).rows[0];

    await expect(engine.query(
      `INSERT INTO promotion_revision_stores
         (workspace_id, promotion_id, promotion_revision_id, source_panel_id, source_panel_revision_id,
          store_id, store_code, chain_id, chain_code, name, is_active, is_serviceable)
       VALUES ($1, $2, $3, $4, $5, $6, '00456', $7, 'BIL', 'Late store', false, false)`,
      [workspaceA, revisionStore.promotionId, revisionStore.promotionRevisionId,
        revisionStore.sourcePanelId, revisionStore.sourcePanelRevisionId, storeA2, chainA],
    )).rejects.toThrow("can only be inserted before sealing");
    await expect(engine.query(
      "UPDATE promotion_revision_stores SET name = 'Mutated' WHERE promotion_revision_id = $1",
      [created.revisionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "DELETE FROM promotion_revision_stores WHERE promotion_revision_id = $1",
      [created.revisionId],
    )).rejects.toThrow("immutable");
  });

  it("creates no-panel drafts as sealed empty scopes and defaults legacy revisions to sealed", async () => {
    const created = await createPromotion(db, userA, promotionInput(workspaceA, "SNAP-006"));
    const detail = await getPromotion(db, userA, created.id);
    expect(detail).toMatchObject({ panelRevisionId: null, panelName: null, storeSnapshot: [] });
    await expect(engine.query(
      "SELECT store_snapshot_sealed FROM promotion_revisions WHERE id = $1",
      [created.revisionId],
    )).resolves.toMatchObject({ rows: [{ store_snapshot_sealed: true }] });

    const legacy = await insertLegacyPromotionRevision(workspaceA, userA, "LEGACY-001");
    expect(legacy.revision.store_snapshot_sealed).toBe(true);
    await expect(engine.query(
      "SELECT count(*)::integer AS count FROM promotion_revision_stores WHERE promotion_revision_id = $1",
      [legacy.revision.id],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it("creates and reads a panel-backed snapshot larger than PostgreSQL's bind parameter limit", async () => {
    const panelId = randomUUID();
    const panelRevisionId = randomUUID();
    const storeCount = 4_682;

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO stores
         (workspace_id, chain_id, store_code, name, street, city, is_active, is_serviceable)
       SELECT $1, $2, 'BULK-' || lpad(sequence.value::text, 5, '0'),
              'Synthetic store ' || sequence.value, 'Test street', 'Praha', true, true
         FROM generate_series(1, $3::integer) AS sequence(value)`,
      [workspaceA, chainA, storeCount],
    );
    await engine.query(
      `INSERT INTO store_panels (id, workspace_id, name, current_revision_id, created_by)
       VALUES ($1, $2, 'Large synthetic panel', $3, $4)`,
      [panelId, workspaceA, panelRevisionId, userA],
    );
    await engine.query(
      `INSERT INTO store_panel_revisions
         (id, panel_id, workspace_id, revision_no, panel_name, created_by)
       VALUES ($1, $2, $3, 1, 'Large synthetic panel', $4)`,
      [panelRevisionId, panelId, workspaceA, userA],
    );
    await engine.query(
      `INSERT INTO store_panel_revision_stores
         (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
          chain_code, store_name, street, city, is_serviceable)
       SELECT $1, $2, store.workspace_id, store.id, store.chain_id, store.store_code,
              chain.chain_code, store.name, store.street, store.city, store.is_serviceable
         FROM stores store
         JOIN chains chain ON chain.id = store.chain_id AND chain.workspace_id = store.workspace_id
        WHERE store.workspace_id = $3 AND store.store_code LIKE 'BULK-%'
        ORDER BY chain.chain_code, store.store_code, store.id`,
      [panelRevisionId, panelId, workspaceA],
    );
    await engine.query(
      "UPDATE store_panel_revisions SET sealed_at = now() WHERE id = $1",
      [panelRevisionId],
    );
    await engine.query("COMMIT");

    const created = await createPromotion(db, userA, promotionInput(workspaceA, "SNAP-LARGE", {
      panelRevisionId,
    }));
    const details = await getPromotion(db, userA, created.id);

    expect(details?.storeSnapshot).toHaveLength(storeCount);
    expect(details?.storeSnapshot[0].storeCode).toBe("BULK-00001");
    expect(details?.storeSnapshot.at(-1)?.storeCode).toBe("BULK-04682");
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM promotion_revision_stores WHERE promotion_revision_id = $1",
      [created.revisionId],
    )).resolves.toMatchObject({ rows: [{ count: storeCount }] });
  }, 30_000);

  it("validates every panel member at commit rather than accepting a matching partial count", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Completeness",
      storeIds: [storeA1, storeA2],
      acknowledgeUnserviceable: true,
    });
    const promotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'SNAP-007', $2) RETURNING id`,
      [workspaceA, userA],
    );
    const revisionId = "00000000-0000-4000-8000-000000000701";
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
          start_date, end_date, snapshot, content_hash, created_by, panel_id, panel_revision_id,
            store_snapshot_sealed, revision_operation)
       VALUES ($1, $2, $3, 1, 'Incomplete', 'Product', 'CDU', '2026-11-02', '2026-11-15',
             '{}', repeat('b', 64), $4, $5, $6, false, 'CREATE')`,
      [revisionId, promotion.rows[0].id, workspaceA, userA, panel.id, panel.currentRevisionId],
    );
    await engine.query(
      `INSERT INTO promotion_revision_stores
         (workspace_id, promotion_id, promotion_revision_id, source_panel_id, source_panel_revision_id,
          store_id, store_code, chain_id, chain_code, name, street, city, is_active, is_serviceable)
       SELECT member.workspace_id, $1, $2, member.panel_id, member.panel_revision_id,
              member.store_id, member.store_code, member.chain_id, member.chain_code,
              member.store_name, member.street, member.city, store.is_active, member.is_serviceable
         FROM store_panel_revision_stores member
         JOIN stores store ON store.id = member.store_id AND store.workspace_id = member.workspace_id
        WHERE member.panel_revision_id = $3
        ORDER BY member.store_id LIMIT 1`,
      [promotion.rows[0].id, revisionId, panel.currentRevisionId],
    );
    await engine.query("UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1", [revisionId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("missing or differs from panel membership");
    await engine.query("ROLLBACK");
  });

  it("rejects a forged active flag at commit and accepts the service-created snapshot", async () => {
    const panel = await createStorePanel(db, userA, {
      workspaceId: workspaceA,
      name: "Active flag validation",
      storeIds: [storeA1, storeA2],
      acknowledgeUnserviceable: true,
    });
    const promotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'SNAP-008', $2) RETURNING id`,
      [workspaceA, userA],
    );
    const revisionId = "00000000-0000-4000-8000-000000000801";
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
          start_date, end_date, snapshot, content_hash, created_by, panel_id, panel_revision_id,
            store_snapshot_sealed, revision_operation)
       VALUES ($1, $2, $3, 1, 'Forged active flag', 'Product', 'CDU', '2026-11-02', '2026-11-15',
             '{}', repeat('c', 64), $4, $5, $6, false, 'CREATE')`,
      [revisionId, promotion.rows[0].id, workspaceA, userA, panel.id, panel.currentRevisionId],
    );
    await engine.query(
      `INSERT INTO promotion_revision_stores
         (workspace_id, promotion_id, promotion_revision_id, source_panel_id, source_panel_revision_id,
          store_id, store_code, chain_id, chain_code, name, street, city, is_active, is_serviceable)
       SELECT member.workspace_id, $1, $2, member.panel_id, member.panel_revision_id,
              member.store_id, member.store_code, member.chain_id, member.chain_code,
              member.store_name, member.street, member.city, NOT store.is_active, member.is_serviceable
         FROM store_panel_revision_stores member
         JOIN stores store ON store.id = member.store_id AND store.workspace_id = member.workspace_id
        WHERE member.panel_revision_id = $3
        ORDER BY member.store_id`,
      [promotion.rows[0].id, revisionId, panel.currentRevisionId],
    );
    await engine.query("UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1", [revisionId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("is_active differs from the current store state");
    await engine.query("ROLLBACK");
    await expect(engine.query(
      "SELECT id FROM promotion_revisions WHERE id = $1",
      [revisionId],
    )).resolves.toMatchObject({ rows: [] });

    await expect(createPromotion(db, userA, promotionInput(workspaceA, "SNAP-009", {
      panelRevisionId: panel.currentRevisionId,
      acknowledgeUnserviceable: true,
    }))).resolves.toMatchObject({ code: "SNAP-009" });
  });
});