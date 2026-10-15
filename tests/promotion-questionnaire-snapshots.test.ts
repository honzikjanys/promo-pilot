import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import { seedSharedQuestionnaires } from "../scripts/seed-questionnaires";
import {
  createQuestionnaire,
  createQuestionnaireVersion,
  getEffectiveQuestionnaireMapping,
  listPublishedQuestionnaireOptions,
  publishQuestionnaireVersion,
  questionnaireContentHash,
  questionnaireDefinitionSchema,
  setQuestionnaireMapping,
  updateQuestionnaireVersion,
} from "@/lib/questionnaire-service";
import {
  appendPromotionDraftRevision,
  createPromotion,
  getPromotion,
  promotionInputSchema,
  promotionRevisionInputSchema,
  WorkspaceAccessError,
} from "@/lib/promotion-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
const definitionA = questionnaireDefinitionSchema.parse({
  title: "Kontrola CDU",
  questions: [{
    id: "40000000-0000-4000-8000-000000000001",
    type: "yesNo",
    label: "Je vystavení na místě?",
    required: true,
  }],
});
const definitionB = questionnaireDefinitionSchema.parse({
  title: "Kontrola CDU upravená",
  questions: [{
    id: "40000000-0000-4000-8000-000000000002",
    type: "text",
    label: "Poznámka k umístění",
    required: false,
  }],
});

let engine: PGlite;
let db: Database;
let requester: string;
let admin: string;
let reader: string;
let foreignAdmin: string;
let workspace: string;
let foreignWorkspace: string;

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
     VALUES ('question-promo-requester@example.test', 'synthetic', 'Requester'),
            ('question-promo-admin@example.test', 'synthetic', 'Admin'),
            ('question-promo-reader@example.test', 'synthetic', 'Reader'),
            ('question-promo-foreign@example.test', 'synthetic', 'Foreign')
     RETURNING id`,
  );
  [requester, admin, reader, foreignAdmin] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Promotion A'), ('Promotion B') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'question-promotion-a'),
            ($2, 'Workspace B', 'question-promotion-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspace, foreignWorkspace] = workspaces.rows.map((item) => item.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'requester'), ($3, $2, 'client_admin'),
            ($4, $2, 'reader'), ($5, $6, 'client_admin')`,
    [requester, workspace, admin, reader, foreignAdmin, foreignWorkspace],
  );
  await seedSharedQuestionnaires(db);
});

afterEach(async () => {
  await engine.close();
});

function promotionInput(code: string, overrides: Record<string, unknown> = {}) {
  return promotionInputSchema.parse({
    workspaceId: workspace,
    code,
    title: "Podzimní promoce",
    productName: "Káva 250 g",
    type: "CDU",
    startDate: "2026-11-02",
    endDate: "2026-11-15",
    ...overrides,
  });
}

async function publishWorkspaceTemplate(definition: typeof definitionA = definitionA) {
  const created = await createQuestionnaire(db, admin, {
    workspaceId: workspace,
    key: "workspace-questionnaire",
    name: "Klientský dotazník",
    definition,
  });
  await updateQuestionnaireVersion(db, admin, created.versionId, {
    expectedVersion: 1,
    definition,
  });
  await publishQuestionnaireVersion(db, admin, created.versionId, 2);
  return created;
}

describe("immutable promotion questionnaire snapshots", () => {
  it("backfills pre-existing promotion revisions when migration 007 is applied", async () => {
    const legacyEngine = new PGlite();
    const legacyQueryable: Queryable = {
      query: async <Row>(text: string, values: readonly unknown[] = []) => {
        const result = await legacyEngine.query<Row>(text, [...values]);
        return { rows: result.rows };
      },
    };
    const legacyDb: Database = {
      ...legacyQueryable,
      connect: async () => ({
        query: legacyQueryable.query.bind(legacyQueryable),
        release: () => undefined,
      }),
    };

    try {
      for (const migration of [
        "001_stage1.sql",
        "002_store_reference_data.sql",
        "003_store_panels.sql",
        "004_store_panel_sealing_upgrade.sql",
        "005_promotion_store_snapshots.sql",
        "006_questionnaires.sql",
      ]) {
        await legacyEngine.exec(await readFile(`${migrationDirectory}/${migration}`, "utf8"));
      }

      const user = await legacyEngine.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name)
         VALUES ('legacy-revision@example.test', 'synthetic', 'Legacy') RETURNING id`,
      );
      const organization = await legacyEngine.query<{ id: string }>(
        "INSERT INTO organizations (name) VALUES ('Legacy test') RETURNING id",
      );
      const clientWorkspace = await legacyEngine.query<{ id: string }>(
        `INSERT INTO client_workspaces (organization_id, name, slug)
         VALUES ($1, 'Legacy workspace', 'legacy-questionnaire-migration') RETURNING id`,
        [organization.rows[0].id],
      );
      await legacyEngine.query(
        "INSERT INTO memberships (user_id, workspace_id, role) VALUES ($1, $2, 'requester')",
        [user.rows[0].id, clientWorkspace.rows[0].id],
      );
      await legacyEngine.query("BEGIN");
      const promotion = await legacyEngine.query<{ id: string }>(
        `INSERT INTO promotions (workspace_id, promotion_code, created_by)
         VALUES ($1, 'LEGACY-007', $2) RETURNING id`,
        [clientWorkspace.rows[0].id, user.rows[0].id],
      );
      const revision = await legacyEngine.query<{ id: string }>(
        `INSERT INTO promotion_revisions
           (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
            start_date, end_date, snapshot, content_hash, created_by)
         VALUES ($1, $2, 1, 'Old revision', 'Synthetic product', 'CDU',
                 '2026-11-02', '2026-11-15', '{}'::jsonb, repeat('a', 64), $3)
         RETURNING id`,
        [promotion.rows[0].id, clientWorkspace.rows[0].id, user.rows[0].id],
      );
      await legacyEngine.query(
        "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
        [revision.rows[0].id, promotion.rows[0].id],
      );
      await legacyEngine.query("COMMIT");

      await legacyEngine.query("BEGIN");
      try {
        await legacyEngine.exec(
          await readFile(`${migrationDirectory}/007_promotion_questionnaire_snapshots.sql`, "utf8"),
        );
        await legacyEngine.query("COMMIT");
      } catch (error) {
        await legacyEngine.query("ROLLBACK");
        throw error;
      }

      const migrated = await legacyEngine.query<{
        questionnaire_mode: string;
        questionnaire_template_id: string | null;
        questionnaire_template_version_id: string | null;
        questionnaire_snapshot: unknown | null;
        questionnaire_schema_version: number | null;
        questionnaire_content_hash: string | null;
        store_snapshot_sealed: boolean;
      }>(
        `SELECT questionnaire_mode, questionnaire_template_id,
                questionnaire_template_version_id, questionnaire_snapshot,
                questionnaire_schema_version, questionnaire_content_hash,
                store_snapshot_sealed
           FROM promotion_revisions WHERE id = $1`,
        [revision.rows[0].id],
      );
      expect(migrated.rows[0]).toEqual({
        questionnaire_mode: "UNCONFIGURED",
        questionnaire_template_id: null,
        questionnaire_template_version_id: null,
        questionnaire_snapshot: null,
        questionnaire_schema_version: null,
        questionnaire_content_hash: null,
        store_snapshot_sealed: true,
      });
      for (const migration of [
        "008_preserve_promotion_store_snapshots.sql",
        "009_client_approval_workflow.sql",
        "010_agency_acceptance.sql",
        "011_revision_operations.sql",
      ]) {
        await legacyEngine.exec(await readFile(`${migrationDirectory}/${migration}`, "utf8"));
      }
      await expect(getPromotion(legacyDb, user.rows[0].id, promotion.rows[0].id))
        .resolves.toMatchObject({
          revisionId: revision.rows[0].id,
          questionnaireMode: "UNCONFIGURED",
          questionnaireTemplateId: null,
          questionnaireVersionId: null,
          questionnaireSnapshot: null,
          questionnaireSchemaVersion: null,
          questionnaireContentHash: null,
        });
    } finally {
      await legacyEngine.close();
    }
  }, 20_000);

  it("snapshots the exact shared CDU version selected by the default mapping", async () => {
    const mapping = await getEffectiveQuestionnaireMapping(db, requester, workspace, "CDU");
    const created = await createPromotion(db, requester, promotionInput("QSNAP-001"));
    const detail = await getPromotion(db, requester, created.id);

    expect(mapping).toMatchObject({ configured: true, source: "AGENCY", mode: "TEMPLATE" });
    expect(detail).toMatchObject({
      questionnaireMode: "TEMPLATE",
      questionnaireTemplateId: mapping.templateId,
      questionnaireTemplateKey: "cdu",
      questionnaireTemplateName: mapping.templateName,
      questionnaireVersionId: mapping.templateVersionId,
      questionnaireVersionNo: mapping.versionNo,
    });
    expect(detail?.questionnaireSnapshot?.questions.length).toBeGreaterThan(0);
    const stored = await engine.query<{
      questionnaire_schema_version: number;
      questionnaire_content_hash: string;
      definition: unknown;
    }>(
      `SELECT r.questionnaire_schema_version, r.questionnaire_content_hash, v.definition
         FROM promotion_revisions r
         JOIN questionnaire_template_versions v
           ON v.id = r.questionnaire_template_version_id
        WHERE r.id = $1`,
      [created.revisionId],
    );
    expect(detail?.questionnaireSnapshot).toEqual(stored.rows[0].definition);
    expect(detail?.questionnaireSchemaVersion).toBe(stored.rows[0].questionnaire_schema_version);
    expect(detail?.questionnaireContentHash).toBe(stored.rows[0].questionnaire_content_hash);
    await expect(engine.query(
      "UPDATE questionnaire_template_versions SET definition = '{}'::jsonb WHERE id = $1",
      [mapping.templateVersionId],
    )).rejects.toThrow("published questionnaire versions are immutable");
    await expect(getPromotion(db, requester, created.id)).resolves.toMatchObject({
      questionnaireSnapshot: detail?.questionnaireSnapshot,
    });
  });

  it("preserves the exact questionnaire version and snapshot when appending an edited draft", async () => {
    const created = await createPromotion(db, requester, promotionInput("QSNAP-EDIT-001"));
    const before = await getPromotion(db, requester, created.id);
    const next = await appendPromotionDraftRevision(db, requester, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Úprava zadání při zachování dotazníku.",
        title: "Upravený koncept",
        productName: "Káva 250 g",
        type: "CDU",
        startDate: "2026-11-03",
        endDate: "2026-11-16",
      }));

    const after = await getPromotion(db, requester, created.id);
    expect(next.revisionNo).toBe(2);
    expect(after).toMatchObject({
      questionnaireMode: before?.questionnaireMode,
      questionnaireTemplateId: before?.questionnaireTemplateId,
      questionnaireVersionId: before?.questionnaireVersionId,
      questionnaireSchemaVersion: before?.questionnaireSchemaVersion,
      questionnaireContentHash: before?.questionnaireContentHash,
      questionnaireSnapshot: before?.questionnaireSnapshot,
    });
    await expect(engine.query(
      `SELECT questionnaire_template_version_id, questionnaire_content_hash, questionnaire_snapshot
         FROM promotion_revisions WHERE id = $1`,
      [created.revisionId],
    )).resolves.toMatchObject({ rows: [{
      questionnaire_template_version_id: before?.questionnaireVersionId,
      questionnaire_content_hash: before?.questionnaireContentHash,
      questionnaire_snapshot: before?.questionnaireSnapshot,
    }] });
  });

  it("uses a new questionnaire selection only when the edit explicitly provides one", async () => {
    const created = await createPromotion(db, requester, promotionInput("QSNAP-EDIT-002"));
    const revised = await appendPromotionDraftRevision(db, requester, created.id,
      promotionRevisionInputSchema.parse({
        expectedVersion: 1,
        changeReason: "Změna režimu dotazníku.",
        title: "Bez dotazníku",
        productName: "Káva 250 g",
        type: "CDU",
        startDate: "2026-11-02",
        endDate: "2026-11-15",
        questionnaire: { mode: "NONE" },
      }));

    expect(revised.revisionNo).toBe(2);
    await expect(getPromotion(db, requester, created.id)).resolves.toMatchObject({
      questionnaireMode: "NONE",
      questionnaireTemplateId: null,
      questionnaireVersionId: null,
      questionnaireSnapshot: null,
      questionnaireContentHash: null,
    });
  });

  it("uses a workspace mapping override ahead of the shared mapping", async () => {
    const local = await publishWorkspaceTemplate();
    await setQuestionnaireMapping(db, admin, {
      workspaceId: workspace,
      promotionType: "CDU",
      mode: "TEMPLATE",
      templateId: local.templateId,
      templateVersionId: local.versionId,
    });

    const mapping = await getEffectiveQuestionnaireMapping(db, requester, workspace, "CDU");
    const created = await createPromotion(db, requester, promotionInput("QSNAP-002"));
    expect(mapping).toMatchObject({ source: "WORKSPACE", templateId: local.templateId });
    await expect(getPromotion(db, requester, created.id)).resolves.toMatchObject({
      questionnaireTemplateId: local.templateId,
      questionnaireSnapshot: definitionA,
    });
  });

  it("keeps explicit NONE distinct from an unmapped Tichá promo", async () => {
    const withoutQuestionnaire = await createPromotion(db, requester, promotionInput("QSNAP-003", {
      questionnaire: { mode: "NONE" },
    }));
    const unresolved = await createPromotion(db, requester, promotionInput("QSNAP-004", {
      type: "Ticha promocni akce",
    }));

    await expect(getPromotion(db, requester, withoutQuestionnaire.id)).resolves.toMatchObject({
      questionnaireMode: "NONE",
      questionnaireTemplateId: null,
      questionnaireSnapshot: null,
    });
    await expect(getPromotion(db, requester, unresolved.id)).resolves.toMatchObject({
      questionnaireMode: "UNCONFIGURED",
      questionnaireTemplateId: null,
      questionnaireSnapshot: null,
    });
    const rows = await engine.query<{ questionnaire_mode: string }>(
      "SELECT questionnaire_mode FROM promotion_revisions WHERE id = ANY($1::uuid[]) ORDER BY revision_no",
      [[withoutQuestionnaire.revisionId, unresolved.revisionId]],
    );
    expect(rows.rows.map((row) => row.questionnaire_mode)).toEqual(["NONE", "UNCONFIGURED"]);
  });

  it("snapshots a manually selected published version and ignores later template versions", async () => {
    const local = await publishWorkspaceTemplate();
    const created = await createPromotion(db, requester, promotionInput("QSNAP-005", {
      questionnaire: { mode: "TEMPLATE", templateVersionId: local.versionId },
    }));
    const next = await createQuestionnaireVersion(db, admin, local.templateId, workspace);
    await updateQuestionnaireVersion(db, admin, next.id, { expectedVersion: 1, definition: definitionB });
    await publishQuestionnaireVersion(db, admin, next.id, 2);

    await expect(getPromotion(db, requester, created.id)).resolves.toMatchObject({
      questionnaireVersionId: local.versionId,
      questionnaireVersionNo: 1,
      questionnaireSnapshot: definitionA,
      questionnaireContentHash: questionnaireContentHash(definitionA),
    });
  });

  it("rejects foreign published versions without disclosure and forbids readers to create", async () => {
    const shared = await getEffectiveQuestionnaireMapping(db, requester, workspace, "CDU");
    const foreign = await createQuestionnaire(db, foreignAdmin, {
      workspaceId: foreignWorkspace,
      key: "foreign-promo-template",
      name: "Foreign template",
      definition: definitionA,
    });
    await updateQuestionnaireVersion(db, foreignAdmin, foreign.versionId, {
      expectedVersion: 1,
      definition: definitionA,
    });
    await publishQuestionnaireVersion(db, foreignAdmin, foreign.versionId, 2);

    const visibleOptions = await listPublishedQuestionnaireOptions(db, requester, workspace);
    expect(visibleOptions.some((option) => option.versionId === foreign.versionId)).toBe(false);

    await expect(createPromotion(db, requester, promotionInput("QSNAP-006", {
      questionnaire: { mode: "TEMPLATE", templateVersionId: foreign.versionId },
    }))).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(createPromotion(db, reader, promotionInput("QSNAP-007")))
      .rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(engine.query(
      "SELECT id FROM promotions WHERE workspace_id = $1 AND promotion_code IN ('QSNAP-006', 'QSNAP-007')",
      [workspace],
    )).resolves.toMatchObject({ rows: [] });

    const mismatchPromotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'QSNAP-WRONG-PAIR', $2) RETURNING id`,
      [workspace, requester],
    );
    await expect(engine.query(
      `INSERT INTO promotion_revisions
         (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
          start_date, end_date, snapshot, content_hash, created_by, questionnaire_mode,
            revision_operation,
          questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
          questionnaire_schema_version, questionnaire_content_hash)
       VALUES ($1, $2, 1, 'Wrong pair', 'Product', 'CDU', '2026-11-02', '2026-11-15',
             '{}'::jsonb, repeat('a', 64), $3, 'TEMPLATE', 'CREATE', $4, $5, $6::jsonb, 1, $7)`,
      [mismatchPromotion.rows[0].id, workspace, requester, shared.templateId, foreign.versionId,
        JSON.stringify(definitionA), questionnaireContentHash(definitionA)],
    )).rejects.toThrow();

    const foreignPromotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'QSNAP-WRONG-SCOPE', $2) RETURNING id`,
      [workspace, requester],
    );
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO promotion_revisions
         (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
          start_date, end_date, snapshot, content_hash, created_by, questionnaire_mode,
            revision_operation,
          questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
          questionnaire_schema_version, questionnaire_content_hash)
       VALUES ($1, $2, 1, 'Wrong scope', 'Product', 'CDU', '2026-11-02', '2026-11-15',
             '{}'::jsonb, repeat('b', 64), $3, 'TEMPLATE', 'CREATE', $4, $5, $6::jsonb, 1, $7)`,
      [foreignPromotion.rows[0].id, workspace, requester, foreign.templateId, foreign.versionId,
        JSON.stringify(definitionA), questionnaireContentHash(definitionA)],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow(
      "promotion questionnaire template is outside workspace",
    );
    await engine.query("ROLLBACK");
  });

  it("keeps legacy rows UNCONFIGURED and rejects direct snapshot or hash tampering at commit", async () => {
    const shared = await getEffectiveQuestionnaireMapping(db, requester, workspace, "CDU");
    const version = await engine.query<{ schemaVersion: number; definition: unknown; contentHash: string }>(
      `SELECT schema_version AS "schemaVersion", definition, content_hash AS "contentHash"
         FROM questionnaire_template_versions WHERE id = $1`,
      [shared.templateVersionId],
    );
    const legacyPromotion = await engine.query<{ id: string }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, 'QSNAP-LEGACY', $2) RETURNING id`,
      [workspace, requester],
    );
    const legacyRevision = await engine.query<{ id: string; questionnaire_mode: string }>(
      `INSERT INTO promotion_revisions
         (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
            start_date, end_date, snapshot, content_hash, created_by, revision_operation)
       VALUES ($1, $2, 1, 'Legacy', 'Product', 'CDU', '2026-11-02', '2026-11-15',
             '{}'::jsonb, repeat('d', 64), $3, 'CREATE')
       RETURNING id, questionnaire_mode`,
      [legacyPromotion.rows[0].id, workspace, requester],
    );
    expect(legacyRevision.rows[0].questionnaire_mode).toBe("UNCONFIGURED");

    const snapshot = version.rows[0].definition;
    const wrongHash = `${version.rows[0].contentHash[0] === "a" ? "b" : "a"}${version.rows[0].contentHash.slice(1)}`;
    for (const mismatch of [
      { definition: { title: "Tampered", questions: [] }, hash: version.rows[0].contentHash },
      { definition: snapshot, hash: wrongHash },
    ]) {
      const promotion = await engine.query<{ id: string }>(
        `INSERT INTO promotions (workspace_id, promotion_code, created_by)
         VALUES ($1, $2, $3) RETURNING id`,
        [workspace, `QSNAP-TAMPER-${Math.random().toString(16).slice(2, 8)}`, requester],
      );
      await engine.query("BEGIN");
      await engine.query(
        `INSERT INTO promotion_revisions
           (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
            start_date, end_date, snapshot, content_hash, created_by, questionnaire_mode,
            revision_operation,
            questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
            questionnaire_schema_version, questionnaire_content_hash)
         VALUES ($1, $2, 1, 'Tampered', 'Product', 'CDU', '2026-11-02', '2026-11-15',
                 '{}'::jsonb, repeat('e', 64), $3, 'TEMPLATE', 'CREATE', $4, $5, $6::jsonb, $7, $8)`,
        [promotion.rows[0].id, workspace, requester, shared.templateId,
          shared.templateVersionId, JSON.stringify(mismatch.definition),
          version.rows[0].schemaVersion, mismatch.hash],
      );
      await expect(engine.query("COMMIT")).rejects.toThrow(
        "promotion questionnaire snapshot differs from its published version",
      );
      await engine.query("ROLLBACK");
    }
  });

  it("does not allow a sealed promotion questionnaire to be edited", async () => {
    const created = await createPromotion(db, requester, promotionInput("QSNAP-008"));
    await expect(engine.query(
      "UPDATE promotion_revisions SET questionnaire_content_hash = repeat('f', 64) WHERE id = $1",
      [created.revisionId],
    )).rejects.toThrow("promotion revisions are immutable");
  });
});