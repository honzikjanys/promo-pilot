import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";
import { comparePromotionRevisions, type PromotionRevisionComparison } from "@/lib/promotion-revision-diff";
import {
  getEffectiveQuestionnaireMapping,
  promotionTypes,
  questionnaireContentHash,
  questionnaireDefinitionSchema,
  type QuestionnaireDefinition,
} from "@/lib/questionnaire-service";

const questionnaireChoiceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("AUTO") }).strict(),
  z.object({ mode: z.literal("NONE") }).strict(),
  z.object({ mode: z.literal("TEMPLATE"), templateVersionId: z.uuid() }).strict(),
]);

const changeReasonSchema = z.string().trim().min(10).max(3000);

export const promotionInputSchema = z.object({
  workspaceId: z.uuid(),
  code: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  productName: z.string().trim().min(1).max(300),
  type: z.enum(promotionTypes),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  panelRevisionId: z.uuid().optional(),
  acknowledgeUnserviceable: z.boolean().default(false),
  questionnaire: questionnaireChoiceSchema.default({ mode: "AUTO" }),
}).refine((promotion) => promotion.startDate <= promotion.endDate, {
  message: "Datum do nesmí být před datem od.",
  path: ["endDate"],
});

export const promotionRevisionInputSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
  changeReason: changeReasonSchema,
  title: z.string().trim().min(1).max(200),
  productName: z.string().trim().min(1).max(300),
  type: z.enum(promotionTypes),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  panelRevisionId: z.uuid().nullable().optional(),
  acknowledgeUnserviceable: z.boolean().default(false),
  questionnaire: questionnaireChoiceSchema.optional(),
}).strict().refine((promotion) => promotion.startDate <= promotion.endDate, {
  message: "Datum do nesmí být před datem od.",
  path: ["endDate"],
});

export const promotionRevisionListQuerySchema = z.object({
  page: z.coerce.number().int().positive().refine(Number.isSafeInteger).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export type PromotionInput = z.infer<typeof promotionInputSchema>;
export type PromotionRevisionInput = z.infer<typeof promotionRevisionInputSchema>;
export const promotionCancellationInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(10).max(3000),
}).strict();

export interface Workspace {
  id: string;
  name: string;
  role: "client_admin" | "requester" | "reader" | "approver";
}

export interface PromotionSummary {
  id: string;
  workspaceId: string;
  code: string;
  revisionId: string;
  revisionNo: number;
  title: string;
  productName: string;
  type: string;
  startDate: string;
  endDate: string;
  revisionOperation: "CREATE" | "CHANGE" | "CANCEL";
  changeReason: string | null;
  createdAt: Date;
}

export interface PromotionStoreSnapshot {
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
}

export interface PromotionDetail extends PromotionSummary {
  workspaceRole: Workspace["role"];
  panelRevisionId: string | null;
  panelName: string | null;
  panelRevisionNo: number | null;
  storeSnapshot: PromotionStoreSnapshot[];
  questionnaireMode: "UNCONFIGURED" | "NONE" | "TEMPLATE";
  questionnaireTemplateId: string | null;
  questionnaireTemplateKey: string | null;
  questionnaireTemplateName: string | null;
  questionnaireVersionId: string | null;
  questionnaireVersionNo: number | null;
  questionnaireSchemaVersion: number | null;
  questionnaireContentHash: string | null;
  questionnaireSnapshot: QuestionnaireDefinition | null;
  acceptedRevisionId: string | null;
  acceptedRevisionNo: number | null;
  acceptedRevisionTitle: string | null;
  acceptedProductName: string | null;
  acceptedStartDate: string | null;
  acceptedEndDate: string | null;
  acceptedRevisionOperation: "CREATE" | "CHANGE" | "CANCEL" | null;
  acceptedChangeReason: string | null;
  vsEffective: {
    revisionId: string;
    revisionNo: number;
    diff: ReturnType<typeof comparePromotionRevisions>;
  } | null;
  currentAgencyStatus: "NOT_SENT" | "RECEIVED" | "NEEDS_INFORMATION" | "ACCEPTED" | "DECLINED" | null;
  acceptedStoreSnapshot: { storeId: string; storeCode: string; chainCode: string; name: string }[];
}

export interface PromotionRevisionHistoryEntry {
  id: string;
  revisionNo: number;
  title: string;
  productName: string;
  type: string;
  startDate: string;
  endDate: string;
  revisionOperation: "CREATE" | "CHANGE" | "CANCEL";
  changeReason: string | null;
  createdAt: Date;
  panelName: string | null;
  panelRevisionNo: number | null;
  questionnaireMode: "UNCONFIGURED" | "NONE" | "TEMPLATE";
  questionnaireTemplateName: string | null;
  questionnaireVersionNo: number | null;
  diff: {
    changes: { field: string; label: string; before: string; after: string }[];
    stores: {
      addedCount: number;
      removedCount: number;
      added: { chainCode: string; storeCode: string }[];
      removed: { chainCode: string; storeCode: string }[];
    };
  } | null;
}

export interface PromotionRevisionHistoryPage {
  revisions: PromotionRevisionHistoryEntry[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

interface ResolvedQuestionnaire {
  mode: "UNCONFIGURED" | "NONE" | "TEMPLATE";
  templateId: string | null;
  templateVersionId: string | null;
  versionNo: number | null;
  schemaVersion: number | null;
  contentHash: string | null;
  definition: QuestionnaireDefinition | null;
}

interface PanelRevisionSource {
  panelId: string;
  panelRevisionId: string;
  workspaceId: string;
  panelName: string;
  revisionNo: number;
}

export class WorkspaceAccessError extends Error {}
export class PromotionForbiddenError extends Error {}
export class PromotionNotFoundError extends Error {}
export class PromotionConflictError extends Error {
  constructor(
    message: string,
    readonly currentRevisionId: string,
    readonly currentRevisionNo: number,
  ) {
    super(message);
    this.name = "PromotionConflictError";
  }
}

export class PromotionValidationError extends Error {}

async function resolveQuestionnaire(
  db: Queryable,
  userId: string,
  workspaceId: string,
  promotionType: (typeof promotionTypes)[number],
  choice: z.infer<typeof questionnaireChoiceSchema>,
): Promise<ResolvedQuestionnaire> {
  let templateVersionId: string | null = null;
  if (choice.mode === "NONE") {
    return {
      mode: "NONE", templateId: null, templateVersionId: null,
      versionNo: null, schemaVersion: null, contentHash: null, definition: null,
    };
  }
  if (choice.mode === "AUTO") {
    const mapping = await getEffectiveQuestionnaireMapping(db, userId, workspaceId, promotionType);
    if (!mapping.configured) {
      return {
        mode: "UNCONFIGURED", templateId: null, templateVersionId: null,
        versionNo: null, schemaVersion: null, contentHash: null, definition: null,
      };
    }
    if (mapping.mode === "NONE") {
      return {
        mode: "NONE", templateId: null, templateVersionId: null,
        versionNo: null, schemaVersion: null, contentHash: null, definition: null,
      };
    }
    templateVersionId = mapping.templateVersionId;
  } else {
    templateVersionId = choice.templateVersionId;
  }

  const version = await db.query<{
    templateId: string;
    versionId: string;
    versionNo: number;
    schemaVersion: number;
    definition: unknown;
    contentHash: string;
  }>(
    `SELECT t.id AS "templateId", v.id AS "versionId", v.version_no AS "versionNo",
            v.schema_version AS "schemaVersion", v.definition, v.content_hash AS "contentHash"
       FROM questionnaire_template_versions v
       JOIN questionnaire_templates t ON t.id = v.template_id
      WHERE v.id = $1 AND v.status = 'PUBLISHED'
        AND (t.scope = 'AGENCY' OR (t.scope = 'WORKSPACE' AND t.workspace_id = $2))
      FOR SHARE OF t, v`,
    [templateVersionId, workspaceId],
  );
  const row = version.rows[0];
  if (!row) throw new WorkspaceAccessError("Published questionnaire version not found");
  const definition = questionnaireDefinitionSchema.parse(row.definition);
  const contentHash = questionnaireContentHash(definition);
  if (contentHash !== row.contentHash) {
    throw new Error("Published questionnaire content hash does not match its definition");
  }
  return {
    mode: "TEMPLATE", templateId: row.templateId, templateVersionId: row.versionId,
    versionNo: row.versionNo, schemaVersion: row.schemaVersion,
    contentHash: row.contentHash, definition,
  };
}

export async function listWorkspaces(
  db: Queryable,
  userId: string,
): Promise<Workspace[]> {
  const result = await db.query<Workspace>(
    `SELECT w.id, w.name, m.role
       FROM memberships m
       JOIN client_workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = $1
      ORDER BY w.name, w.id`,
    [userId],
  );
  return result.rows;
}

async function requireWorkspaceAccess(
  db: Queryable,
  userId: string,
  workspaceId: string,
  lockMembership = false,
): Promise<Workspace> {
  const result = await db.query<Workspace>(
    `SELECT w.id, w.name, m.role
       FROM memberships m
       JOIN client_workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = $1 AND m.workspace_id = $2
      ${lockMembership ? "FOR SHARE OF m" : ""}`,
    [userId, workspaceId],
  );
  const workspace = result.rows[0];
  if (!workspace) throw new WorkspaceAccessError("Workspace access denied");
  return workspace;
}

export async function listPromotions(
  db: Queryable,
  userId: string,
  workspaceId: string,
): Promise<PromotionSummary[]> {
  type PromotionRow = Omit<PromotionSummary, "id"> & { id: string | null };
  const result = await db.query<PromotionRow>(
    `WITH authorized_workspace AS MATERIALIZED (
       SELECT m.workspace_id
         FROM memberships m
        WHERE m.user_id = $1 AND m.workspace_id = $2
     )
    SELECT p.id, p.workspace_id AS "workspaceId", p.promotion_code AS code, r.id AS "revisionId",
            r.revision_no AS "revisionNo", r.title,
            r.product_name AS "productName", r.promotion_type AS type,
            r.start_date::text AS "startDate", r.end_date::text AS "endDate",
            r.revision_operation AS "revisionOperation", r.change_reason AS "changeReason",
            r.created_at AS "createdAt"
       FROM authorized_workspace a
       LEFT JOIN promotions p ON p.workspace_id = a.workspace_id
       LEFT JOIN promotion_revisions r
         ON r.id = p.current_revision_id
        AND r.promotion_id = p.id
        AND r.workspace_id = p.workspace_id
      WHERE p.id IS NULL OR r.id IS NOT NULL
      ORDER BY r.start_date, p.promotion_code`,
    [userId, workspaceId],
  );
  if (result.rows.length === 0) throw new WorkspaceAccessError("Workspace access denied");
  return result.rows.filter((promotion): promotion is PromotionSummary => promotion.id !== null);
}

export async function getPromotion(
  db: Queryable,
  userId: string,
  promotionId: string,
): Promise<PromotionDetail | null> {
  const result = await db.query<PromotionDetail & {
    acceptedType: string | null;
    acceptedPanelRevisionId: string | null;
    acceptedPanelName: string | null;
    acceptedPanelRevisionNo: number | null;
    acceptedQuestionnaireMode: PromotionRevisionComparison["questionnaireMode"] | null;
    acceptedQuestionnaireVersionId: string | null;
    acceptedQuestionnaireTemplateName: string | null;
    acceptedQuestionnaireTemplateScope: "AGENCY" | "WORKSPACE" | null;
    acceptedQuestionnaireTemplateKey: string | null;
    acceptedQuestionnaireVersionNo: number | null;
    acceptedQuestionnaireContentHash: string | null;
    questionnaireTemplateScope: "AGENCY" | "WORKSPACE" | null;
    questionnaireTemplateKey: string | null;
  }>(
        `SELECT p.id, p.workspace_id AS "workspaceId", p.promotion_code AS code,
          m.role AS "workspaceRole", r.id AS "revisionId",
            r.revision_no AS "revisionNo", r.title,
            r.product_name AS "productName", r.promotion_type AS type,
            r.start_date::text AS "startDate", r.end_date::text AS "endDate",
            r.created_at AS "createdAt", r.panel_revision_id AS "panelRevisionId",
            r.revision_operation AS "revisionOperation", r.change_reason AS "changeReason",
            source.panel_name AS "panelName", source.revision_no AS "panelRevisionNo",
            r.questionnaire_mode AS "questionnaireMode",
            r.questionnaire_template_id AS "questionnaireTemplateId",
            template.template_key AS "questionnaireTemplateKey",
            template.name AS "questionnaireTemplateName",
            r.questionnaire_template_version_id AS "questionnaireVersionId",
            version.version_no AS "questionnaireVersionNo",
            r.questionnaire_schema_version AS "questionnaireSchemaVersion",
            r.questionnaire_content_hash AS "questionnaireContentHash",
            template.scope AS "questionnaireTemplateScope",
            template.template_key AS "questionnaireTemplateKey",
            r.questionnaire_snapshot AS "questionnaireSnapshot",
            accepted.id AS "acceptedRevisionId", accepted.revision_no AS "acceptedRevisionNo",
            accepted.title AS "acceptedRevisionTitle",
            accepted.product_name AS "acceptedProductName",
            accepted.promotion_type AS "acceptedType",
            accepted.start_date::text AS "acceptedStartDate",
            accepted.end_date::text AS "acceptedEndDate",
            accepted.revision_operation AS "acceptedRevisionOperation",
            accepted.change_reason AS "acceptedChangeReason",
            accepted.panel_revision_id AS "acceptedPanelRevisionId",
            accepted_panel.panel_name AS "acceptedPanelName",
            accepted_panel.revision_no AS "acceptedPanelRevisionNo",
            accepted.questionnaire_mode AS "acceptedQuestionnaireMode",
            accepted.questionnaire_template_version_id AS "acceptedQuestionnaireVersionId",
            accepted_template.name AS "acceptedQuestionnaireTemplateName",
            accepted_template.scope AS "acceptedQuestionnaireTemplateScope",
            accepted_template.template_key AS "acceptedQuestionnaireTemplateKey",
            accepted_version.version_no AS "acceptedQuestionnaireVersionNo",
            accepted.questionnaire_content_hash AS "acceptedQuestionnaireContentHash",
            current_acceptance.status AS "currentAgencyStatus"
       FROM promotions p
       JOIN memberships m
         ON m.workspace_id = p.workspace_id AND m.user_id = $1
       JOIN promotion_revisions r
         ON r.id = p.current_revision_id
        AND r.promotion_id = p.id
        AND r.workspace_id = p.workspace_id
         LEFT JOIN store_panel_revisions source
           ON source.id = r.panel_revision_id
          AND source.panel_id = r.panel_id
          AND source.workspace_id = r.workspace_id
         LEFT JOIN questionnaire_templates template
           ON template.id = r.questionnaire_template_id
         LEFT JOIN questionnaire_template_versions version
           ON version.id = r.questionnaire_template_version_id
          AND version.template_id = r.questionnaire_template_id
         LEFT JOIN promotion_revisions accepted
           ON accepted.id = p.accepted_revision_id
          AND accepted.promotion_id = p.id
          AND accepted.workspace_id = p.workspace_id
         LEFT JOIN store_panel_revisions accepted_panel
           ON accepted_panel.id = accepted.panel_revision_id
          AND accepted_panel.panel_id = accepted.panel_id
          AND accepted_panel.workspace_id = accepted.workspace_id
         LEFT JOIN questionnaire_templates accepted_template
           ON accepted_template.id = accepted.questionnaire_template_id
         LEFT JOIN questionnaire_template_versions accepted_version
           ON accepted_version.id = accepted.questionnaire_template_version_id
          AND accepted_version.template_id = accepted.questionnaire_template_id
         LEFT JOIN agency_acceptances current_acceptance
           ON current_acceptance.revision_id = r.id
          AND current_acceptance.promotion_id = p.id
          AND current_acceptance.workspace_id = p.workspace_id
      WHERE p.id = $2`,
    [userId, promotionId],
  );
    const promotion = result.rows[0];
    if (!promotion) return null;
    const stores = await db.query<PromotionStoreSnapshot>(
      `SELECT workspace_id AS "workspaceId", promotion_id AS "promotionId",
              promotion_revision_id AS "promotionRevisionId", source_panel_id AS "sourcePanelId",
              source_panel_revision_id AS "sourcePanelRevisionId", store_id AS "storeId",
              store_code AS "storeCode", chain_id AS "chainId", chain_code AS "chainCode",
              name, street, city, is_active AS "isActive", is_serviceable AS "isServiceable"
         FROM promotion_revision_stores
        WHERE promotion_revision_id = $1
        ORDER BY chain_code, store_code, store_id`,
      [promotion.revisionId],
    );
    const acceptedStores = promotion.acceptedRevisionId
      ? await db.query<{ storeId: string; storeCode: string; chainCode: string; name: string }>(
        `SELECT store_id AS "storeId", store_code AS "storeCode", chain_code AS "chainCode", name
           FROM promotion_revision_stores
          WHERE promotion_revision_id = $1
          ORDER BY chain_code, store_code, store_id`,
        [promotion.acceptedRevisionId],
      )
      : { rows: [] as { storeId: string; storeCode: string; chainCode: string; name: string }[] };
    const vsEffective = promotion.acceptedRevisionId
      && promotion.acceptedRevisionId !== promotion.revisionId
      ? {
        revisionId: promotion.acceptedRevisionId,
        revisionNo: promotion.acceptedRevisionNo!,
        diff: comparePromotionRevisions(
          {
            title: promotion.acceptedRevisionTitle!,
            productName: promotion.acceptedProductName!,
            type: promotion.acceptedType!,
            startDate: promotion.acceptedStartDate!,
            endDate: promotion.acceptedEndDate!,
            operation: promotion.acceptedRevisionOperation!,
            reason: promotion.acceptedChangeReason,
            panelRevisionId: promotion.acceptedPanelRevisionId,
            panelName: promotion.acceptedPanelName,
            panelRevisionNo: promotion.acceptedPanelRevisionNo,
            questionnaireMode: promotion.acceptedQuestionnaireMode!,
            questionnaireVersionId: promotion.acceptedQuestionnaireVersionId,
            questionnaireTemplateName: promotion.acceptedQuestionnaireTemplateName,
            questionnaireTemplateScope: promotion.acceptedQuestionnaireTemplateScope,
            questionnaireTemplateKey: promotion.acceptedQuestionnaireTemplateKey,
            questionnaireVersionNo: promotion.acceptedQuestionnaireVersionNo,
            questionnaireContentHash: promotion.acceptedQuestionnaireContentHash,
          },
          {
            title: promotion.title,
            productName: promotion.productName,
            type: promotion.type,
            startDate: promotion.startDate,
            endDate: promotion.endDate,
            operation: promotion.revisionOperation,
            reason: promotion.changeReason,
            panelRevisionId: promotion.panelRevisionId,
            panelName: promotion.panelName,
            panelRevisionNo: promotion.panelRevisionNo,
            questionnaireMode: promotion.questionnaireMode,
            questionnaireVersionId: promotion.questionnaireVersionId,
            questionnaireTemplateName: promotion.questionnaireTemplateName,
            questionnaireTemplateScope: promotion.questionnaireTemplateScope,
            questionnaireTemplateKey: promotion.questionnaireTemplateKey,
            questionnaireVersionNo: promotion.questionnaireVersionNo,
            questionnaireContentHash: promotion.questionnaireContentHash,
          },
          acceptedStores.rows,
          stores.rows,
        ),
      }
      : null;
    return {
      ...promotion,
      storeSnapshot: stores.rows,
      acceptedStoreSnapshot: acceptedStores.rows,
      vsEffective,
    };
}

export async function listPromotionRevisions(
  db: Queryable,
  userId: string,
  promotionId: string,
  paging: z.infer<typeof promotionRevisionListQuerySchema>,
): Promise<PromotionRevisionHistoryPage | null> {
  const authorized = await db.query<{ workspaceId: string }>(
    `SELECT p.workspace_id AS "workspaceId"
       FROM promotions p
       JOIN memberships m ON m.workspace_id = p.workspace_id AND m.user_id = $1
      WHERE p.id = $2`,
    [userId, promotionId],
  );
  const workspaceId = authorized.rows[0]?.workspaceId;
  if (!workspaceId) return null;

  const countResult = await db.query<{ total: number }>(
    `SELECT count(*)::integer AS total
       FROM promotion_revisions
      WHERE promotion_id = $1 AND workspace_id = $2`,
    [promotionId, workspaceId],
  );
  const total = countResult.rows[0]?.total ?? 0;
  const revisionsResult = await db.query<RevisionHistoryRow>(
    `SELECT r.id, r.revision_no AS "revisionNo", r.title,
            r.product_name AS "productName", r.promotion_type AS type,
            r.start_date::text AS "startDate", r.end_date::text AS "endDate",
            r.created_at AS "createdAt", r.panel_revision_id AS "panelRevisionId",
            r.revision_operation AS "revisionOperation", r.change_reason AS "changeReason",
            panel.panel_name AS "panelName", panel.revision_no AS "panelRevisionNo",
            r.questionnaire_mode AS "questionnaireMode",
            r.questionnaire_template_version_id AS "questionnaireVersionId",
            template.name AS "questionnaireTemplateName",
            template.scope AS "questionnaireTemplateScope",
            template.template_key AS "questionnaireTemplateKey",
            version.version_no AS "questionnaireVersionNo",
            r.questionnaire_content_hash AS "questionnaireContentHash",
            previous.id AS "previousRevisionId", previous.title AS "previousTitle",
            previous.product_name AS "previousProductName", previous.promotion_type AS "previousType",
            previous.start_date::text AS "previousStartDate", previous.end_date::text AS "previousEndDate",
            previous.panel_revision_id AS "previousPanelRevisionId",
            previous_panel.panel_name AS "previousPanelName",
            previous_panel.revision_no AS "previousPanelRevisionNo",
            previous.questionnaire_mode AS "previousQuestionnaireMode",
            previous.questionnaire_template_version_id AS "previousQuestionnaireVersionId",
            previous_template.name AS "previousQuestionnaireTemplateName",
            previous_template.scope AS "previousQuestionnaireTemplateScope",
            previous_template.template_key AS "previousQuestionnaireTemplateKey",
            previous_version.version_no AS "previousQuestionnaireVersionNo",
            previous.questionnaire_content_hash AS "previousQuestionnaireContentHash"
       FROM promotion_revisions r
       LEFT JOIN promotion_revisions previous
         ON previous.promotion_id = r.promotion_id
        AND previous.workspace_id = r.workspace_id
        AND previous.revision_no = r.revision_no - 1
       LEFT JOIN store_panel_revisions panel
         ON panel.id = r.panel_revision_id AND panel.workspace_id = r.workspace_id
       LEFT JOIN store_panel_revisions previous_panel
         ON previous_panel.id = previous.panel_revision_id
        AND previous_panel.workspace_id = previous.workspace_id
       LEFT JOIN questionnaire_templates template ON template.id = r.questionnaire_template_id
       LEFT JOIN questionnaire_template_versions version
         ON version.id = r.questionnaire_template_version_id
        AND version.template_id = r.questionnaire_template_id
       LEFT JOIN questionnaire_templates previous_template
         ON previous_template.id = previous.questionnaire_template_id
       LEFT JOIN questionnaire_template_versions previous_version
         ON previous_version.id = previous.questionnaire_template_version_id
        AND previous_version.template_id = previous.questionnaire_template_id
      WHERE r.promotion_id = $1 AND r.workspace_id = $2
      ORDER BY r.revision_no DESC
      LIMIT $3 OFFSET $4`,
    [promotionId, workspaceId, paging.pageSize, (paging.page - 1) * paging.pageSize],
  );
  const rows = revisionsResult.rows;
  const storeDiffs = new Map<string, {
    addedCount: number;
    removedCount: number;
    added: { chainCode: string; storeCode: string }[];
    removed: { chainCode: string; storeCode: string }[];
  }>();
  const rowsWithPrevious = rows.filter((row) => row.previousRevisionId !== null);
  if (rowsWithPrevious.length) {
    const storeDiffResult = await db.query<StoreDiffRow>(
      `WITH pairs AS (
         SELECT * FROM unnest($1::uuid[], $2::uuid[]) AS pair(revision_id, previous_revision_id)
       ), changes AS (
         SELECT pair.revision_id, 'added' AS change_type, current.chain_code, current.store_code, current.store_id
           FROM pairs pair
           JOIN promotion_revision_stores current ON current.promotion_revision_id = pair.revision_id
           LEFT JOIN promotion_revision_stores previous
             ON previous.promotion_revision_id = pair.previous_revision_id
            AND previous.store_id = current.store_id
          WHERE previous.store_id IS NULL
         UNION ALL
         SELECT pair.revision_id, 'removed' AS change_type, previous.chain_code, previous.store_code, previous.store_id
           FROM pairs pair
           JOIN promotion_revision_stores previous ON previous.promotion_revision_id = pair.previous_revision_id
           LEFT JOIN promotion_revision_stores current
             ON current.promotion_revision_id = pair.revision_id
            AND current.store_id = previous.store_id
          WHERE current.store_id IS NULL
       ), ranked AS (
         SELECT *, row_number() OVER (
           PARTITION BY revision_id, change_type ORDER BY chain_code, store_code, store_id
         ) AS sample_no
           FROM changes
       )
       SELECT revision_id AS "revisionId", change_type AS "changeType",
              count(*)::integer AS count,
              coalesce(json_agg(json_build_object('chainCode', chain_code, 'storeCode', store_code)
                ORDER BY chain_code, store_code) FILTER (WHERE sample_no <= 10), '[]'::json) AS stores
         FROM ranked
        GROUP BY revision_id, change_type`,
      [rowsWithPrevious.map((row) => row.id), rowsWithPrevious.map((row) => row.previousRevisionId)],
    );
    for (const item of storeDiffResult.rows) {
      const diff = storeDiffs.get(item.revisionId) ?? {
        addedCount: 0, removedCount: 0, added: [], removed: [],
      };
      if (item.changeType === "added") {
        diff.addedCount = item.count;
        diff.added = item.stores;
      } else {
        diff.removedCount = item.count;
        diff.removed = item.stores;
      }
      storeDiffs.set(item.revisionId, diff);
    }
  }

  const revisions = rows.map((row): PromotionRevisionHistoryEntry => {
    if (!row.previousRevisionId) {
      return {
        id: row.id,
        revisionNo: row.revisionNo,
        title: row.title,
        productName: row.productName,
        type: row.type,
        startDate: row.startDate,
        endDate: row.endDate,
        createdAt: row.createdAt,
        panelName: row.panelName,
        panelRevisionNo: row.panelRevisionNo,
        questionnaireMode: row.questionnaireMode,
        revisionOperation: row.revisionOperation,
        changeReason: row.changeReason,
        questionnaireTemplateName: row.questionnaireTemplateName,
        questionnaireVersionNo: row.questionnaireVersionNo,
        diff: null,
      };
    }
    const changes: NonNullable<PromotionRevisionHistoryEntry["diff"]>["changes"] = [];
    const addChange = (field: string, label: string, before: string, after: string) => {
      if (before !== after) changes.push({ field, label, before, after });
    };
    addChange("title", "Název", row.previousTitle!, row.title);
    addChange("productName", "Produkt / skupina", row.previousProductName!, row.productName);
    addChange("type", "Typ", row.previousType!, row.type);
    addChange("startDate", "Datum od", row.previousStartDate!, row.startDate);
    addChange("endDate", "Datum do", row.previousEndDate!, row.endDate);
    if (row.previousPanelRevisionId !== row.panelRevisionId) {
      addChange("panel", "Panel", panelDescription(row.previousPanelName, row.previousPanelRevisionNo),
        panelDescription(row.panelName, row.panelRevisionNo));
    }
    if (row.previousQuestionnaireMode !== row.questionnaireMode
      || row.previousQuestionnaireVersionId !== row.questionnaireVersionId
      || row.previousQuestionnaireContentHash !== row.questionnaireContentHash) {
      addChange("questionnaire", "Dotazník", questionnaireDescription(
        row.previousQuestionnaireMode,
        row.previousQuestionnaireTemplateName,
        row.previousQuestionnaireTemplateScope,
        row.previousQuestionnaireTemplateKey,
        row.previousQuestionnaireVersionNo,
      ), questionnaireDescription(
        row.questionnaireMode,
        row.questionnaireTemplateName,
        row.questionnaireTemplateScope,
        row.questionnaireTemplateKey,
        row.questionnaireVersionNo,
      ));
    }
    return {
      id: row.id,
      revisionNo: row.revisionNo,
      title: row.title,
      productName: row.productName,
      type: row.type,
      startDate: row.startDate,
      endDate: row.endDate,
      createdAt: row.createdAt,
      panelName: row.panelName,
      panelRevisionNo: row.panelRevisionNo,
      questionnaireMode: row.questionnaireMode,
      revisionOperation: row.revisionOperation,
      changeReason: row.changeReason,
      questionnaireTemplateName: row.questionnaireTemplateName,
      questionnaireVersionNo: row.questionnaireVersionNo,
      diff: {
        changes,
        stores: storeDiffs.get(row.id) ?? { addedCount: 0, removedCount: 0, added: [], removed: [] },
      },
    };
  });
  return {
    revisions,
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    hasMore: paging.page * paging.pageSize < total,
  };
}

function panelDescription(name: string | null, revisionNo: number | null): string {
  return name && revisionNo !== null ? `${name} · revize ${revisionNo}` : "Bez panelu";
}

function questionnaireDescription(
  mode: "UNCONFIGURED" | "NONE" | "TEMPLATE" | null,
  templateName: string | null,
  templateScope: "AGENCY" | "WORKSPACE" | null,
  templateKey: string | null,
  versionNo: number | null,
): string {
  if (mode === "NONE") return "Bez dotazníku";
  if (mode === "UNCONFIGURED" || mode === null) return "Nenakonfigurováno";
  const scope = templateScope === "AGENCY" ? "agentura" : "klient";
  const identity = templateKey ? `${scope} / ${templateKey}` : scope;
  return `${templateName ?? "Dotazník"} · ${identity}${versionNo === null ? "" : ` · verze ${versionNo}`}`;
}

interface RevisionHistoryRow extends PromotionRevisionHistoryEntry {
  revisionOperation: "CREATE" | "CHANGE" | "CANCEL";
  panelRevisionId: string | null;
  questionnaireVersionId: string | null;
  questionnaireTemplateScope: "AGENCY" | "WORKSPACE" | null;
  questionnaireTemplateKey: string | null;
  questionnaireContentHash: string | null;
  previousRevisionId: string | null;
  previousTitle: string | null;
  previousProductName: string | null;
  previousType: string | null;
  previousStartDate: string | null;
  previousEndDate: string | null;
  previousPanelRevisionId: string | null;
  previousPanelName: string | null;
  previousPanelRevisionNo: number | null;
  previousQuestionnaireMode: "UNCONFIGURED" | "NONE" | "TEMPLATE" | null;
  previousQuestionnaireVersionId: string | null;
  previousQuestionnaireTemplateName: string | null;
  previousQuestionnaireTemplateScope: "AGENCY" | "WORKSPACE" | null;
  previousQuestionnaireTemplateKey: string | null;
  previousQuestionnaireVersionNo: number | null;
  previousQuestionnaireContentHash: string | null;
}

interface StoreDiffRow {
  revisionId: string;
  changeType: "added" | "removed";
  count: number;
  stores: { chainCode: string; storeCode: string }[];
}

  export async function appendPromotionDraftRevision(
    db: Database,
    userId: string,
    promotionId: string,
    input: PromotionRevisionInput,
  ): Promise<PromotionSummary> {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const promotion = await appendPromotionDraftRevisionWithinTransaction(
        client, userId, promotionId, input,
      );
      await client.query("COMMIT");
      return promotion;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

export async function appendPromotionDraftRevisionWithinTransaction(
  client: Queryable,
  userId: string,
  promotionId: string,
  input: PromotionRevisionInput,
  approvalReturn = false,
  returnFeedback?: string,
): Promise<PromotionSummary> {
  const parsedInput = promotionRevisionInputSchema.safeParse(input);
  if (!parsedInput.success) {
    throw new PromotionValidationError("Zadejte smysluplný důvod změny a zkontrolujte údaje revize.");
  }
  input = parsedInput.data;
      const lookup = await client.query<{ workspaceId: string }>(
        `SELECT workspace_id AS "workspaceId" FROM promotions WHERE id = $1`,
        [promotionId],
      );
      const workspaceId = lookup.rows[0]?.workspaceId;
      if (!workspaceId) throw new PromotionNotFoundError("Promotion not found");
      const workspace = await requireWorkspaceAccess(client, userId, workspaceId, true);
      if (!approvalReturn && workspace.role !== "client_admin" && workspace.role !== "requester") {
        throw new PromotionForbiddenError("Workspace is read-only");
      }

      const currentResult = await client.query<{
        currentRevisionId: string;
        revisionNo: number;
        revisionOperation: "CREATE" | "CHANGE" | "CANCEL";
        changeReason: string | null;
        snapshot: unknown;
        contentHash: string;
        title: string;
        productName: string;
        type: (typeof promotionTypes)[number];
        startDate: string;
        endDate: string;
        panelId: string | null;
        panelRevisionId: string | null;
        questionnaireMode: ResolvedQuestionnaire["mode"];
        questionnaireTemplateId: string | null;
        questionnaireVersionId: string | null;
        questionnaireSnapshot: unknown | null;
        questionnaireSchemaVersion: number | null;
        questionnaireContentHash: string | null;
      }>(
        `SELECT p.current_revision_id AS "currentRevisionId", r.revision_no AS "revisionNo",
          r.revision_operation AS "revisionOperation", r.change_reason AS "changeReason",
                r.snapshot, r.content_hash AS "contentHash",
                r.title, r.product_name AS "productName", r.promotion_type AS type,
                r.start_date::text AS "startDate", r.end_date::text AS "endDate",
                r.panel_id AS "panelId", r.panel_revision_id AS "panelRevisionId",
                r.questionnaire_mode AS "questionnaireMode",
                r.questionnaire_template_id AS "questionnaireTemplateId",
                r.questionnaire_template_version_id AS "questionnaireVersionId",
                r.questionnaire_snapshot AS "questionnaireSnapshot",
                r.questionnaire_schema_version AS "questionnaireSchemaVersion",
                r.questionnaire_content_hash AS "questionnaireContentHash"
           FROM promotions p
           JOIN promotion_revisions r
             ON r.id = p.current_revision_id AND r.promotion_id = p.id AND r.workspace_id = p.workspace_id
          WHERE p.id = $1 AND p.workspace_id = $2
          FOR UPDATE OF p`,
        [promotionId, workspaceId],
      );
      const current = currentResult.rows[0];
      if (!current) throw new PromotionNotFoundError("Promotion not found");
      if (!approvalReturn && current.revisionOperation === "CANCEL") {
        throw new PromotionValidationError("Zrušenou akci nelze dále upravovat.");
      }
      const pendingApproval = await client.query(
        `SELECT id FROM approval_requests
          WHERE promotion_id = $1 AND status = 'IN_APPROVAL'
          LIMIT 1 FOR UPDATE`,
        [promotionId],
      );
      if (pendingApproval.rows.length) {
        throw new PromotionValidationError("Koncept nelze upravit, dokud čeká na klientské schválení.");
      }
      const pendingAgencyAcceptance = await client.query(
        `SELECT id FROM agency_acceptances
          WHERE promotion_id = $1 AND status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION')
          LIMIT 1 FOR UPDATE`,
        [promotionId],
      );
      if (pendingAgencyAcceptance.rows.length) {
        throw new PromotionValidationError("Koncept nelze upravit, dokud agentura nedokončí otevřený požadavek.");
      }
      if (input.expectedVersion === undefined) {
        throw new PromotionValidationError("Očekávaná revize je povinná.");
      }
      if (current.revisionNo !== input.expectedVersion) {
        throw new PromotionConflictError(
          "Promotion was updated by another user", current.currentRevisionId, current.revisionNo,
        );
      }

      const panelWasProvided = input.panelRevisionId !== undefined;
      let panel: PanelRevisionSource | null = null;
      let snapshotStores: Omit<PromotionStoreSnapshot, "promotionId" | "promotionRevisionId">[] = [];
      if (!panelWasProvided && current.panelRevisionId) {
        const panelResult = await client.query<PanelRevisionSource>(
          `SELECT panel_id AS "panelId", id AS "panelRevisionId", workspace_id AS "workspaceId",
                  panel_name AS "panelName", revision_no AS "revisionNo"
             FROM store_panel_revisions
            WHERE id = $1 AND panel_id = $2 AND workspace_id = $3 AND sealed_at IS NOT NULL`,
          [current.panelRevisionId, current.panelId, workspaceId],
        );
        panel = panelResult.rows[0] ?? null;
        if (!panel) throw new PromotionValidationError("Panel snapshot této revize již není dostupný.");
      } else if (input.panelRevisionId) {
        const panelResult = await client.query<PanelRevisionSource>(
          `SELECT panel_id AS "panelId", id AS "panelRevisionId", workspace_id AS "workspaceId",
                  panel_name AS "panelName", revision_no AS "revisionNo"
             FROM store_panel_revisions
            WHERE id = $1 AND workspace_id = $2 AND sealed_at IS NOT NULL
            FOR SHARE`,
          [input.panelRevisionId, workspaceId],
        );
        panel = panelResult.rows[0] ?? null;
        if (!panel) throw new WorkspaceAccessError("Workspace access denied");
      }

      if (panel) {
        const storeResult = panelWasProvided
          ? await client.query<Omit<PromotionStoreSnapshot, "promotionId" | "promotionRevisionId">>(
            `SELECT member.workspace_id AS "workspaceId", member.panel_id AS "sourcePanelId",
                    member.panel_revision_id AS "sourcePanelRevisionId", member.store_id AS "storeId",
                    member.store_code AS "storeCode", member.chain_id AS "chainId",
                    member.chain_code AS "chainCode", member.store_name AS name,
                    member.street, member.city, store.is_active AS "isActive",
                    member.is_serviceable AS "isServiceable"
               FROM store_panel_revision_stores member
               JOIN stores store ON store.id = member.store_id AND store.workspace_id = member.workspace_id
              WHERE member.panel_revision_id = $1 AND member.panel_id = $2 AND member.workspace_id = $3
              ORDER BY member.chain_code, member.store_code, member.store_id
              FOR SHARE OF store`,
            [panel.panelRevisionId, panel.panelId, workspaceId],
          )
          : await client.query<Omit<PromotionStoreSnapshot, "promotionId" | "promotionRevisionId">>(
                `SELECT snapshot.workspace_id AS "workspaceId", snapshot.source_panel_id AS "sourcePanelId",
                    snapshot.source_panel_revision_id AS "sourcePanelRevisionId", snapshot.store_id AS "storeId",
                    snapshot.store_code AS "storeCode", snapshot.chain_id AS "chainId",
                    snapshot.chain_code AS "chainCode", snapshot.name, snapshot.street, snapshot.city,
                  snapshot.is_active AS "isActive", snapshot.is_serviceable AS "isServiceable"
               FROM promotion_revision_stores snapshot
              WHERE snapshot.promotion_revision_id = $1
              ORDER BY snapshot.chain_code, snapshot.store_code, snapshot.store_id
                  FOR SHARE OF snapshot`,
            [current.currentRevisionId],
          );
        snapshotStores = storeResult.rows;
        if (panelWasProvided && !input.acknowledgeUnserviceable
          && snapshotStores.some((store) => !store.isServiceable)) {
          throw new PromotionValidationError("Potvrďte, že chcete do akce zahrnout neservisovatelné prodejny.");
        }
      }

      let questionnaire: ResolvedQuestionnaire;
      if (input.questionnaire) {
        questionnaire = await resolveQuestionnaire(
          client, userId, workspaceId, input.type, input.questionnaire,
        );
      } else {
        const definition = current.questionnaireSnapshot === null
          ? null
          : questionnaireDefinitionSchema.parse(current.questionnaireSnapshot);
        const contentHash = definition ? questionnaireContentHash(definition) : null;
        if (contentHash !== current.questionnaireContentHash) {
          throw new PromotionValidationError("Snapshot dotazníku této revize není platný.");
        }
        questionnaire = {
          mode: current.questionnaireMode,
          templateId: current.questionnaireTemplateId,
          templateVersionId: current.questionnaireVersionId,
          versionNo: null,
          schemaVersion: current.questionnaireSchemaVersion,
          contentHash: current.questionnaireContentHash,
          definition,
        };
      }

      const title = input.title;
      const productName = input.productName;
      const type = input.type;
      const startDate = input.startDate;
      const endDate = input.endDate;
      const revisionId = randomUUID();
      const revisionOperation = approvalReturn && current.revisionOperation !== "CREATE"
        ? current.revisionOperation
        : approvalReturn ? "CHANGE" : "CHANGE";
      const changeReason = approvalReturn
        ? [current.changeReason, `Vráceno k doplnění: ${returnFeedback ?? "bez dalšího komentáře"}`]
          .filter((reason): reason is string => Boolean(reason?.trim()))
          .join("\n\n")
        : input.changeReason;
      const stores = snapshotStores.map((store) => ({
        ...store,
        promotionId,
        promotionRevisionId: revisionId,
      }));
      const code = (await client.query<{ code: string }>(
        "SELECT promotion_code AS code FROM promotions WHERE id = $1",
        [promotionId],
      )).rows[0].code;
      const snapshot = approvalReturn && current.revisionOperation === "CANCEL"
        ? current.snapshot
        : {
        schemaVersion: 1,
        code,
        title,
        productName,
        type,
        startDate,
        endDate,
        panel: panel ? {
          panelId: panel.panelId,
          panelRevisionId: panel.panelRevisionId,
          name: panel.panelName,
          revisionNo: panel.revisionNo,
        } : null,
        stores,
        questionnaire: {
          mode: questionnaire.mode,
          templateId: questionnaire.templateId,
          templateVersionId: questionnaire.templateVersionId,
          schemaVersion: questionnaire.schemaVersion,
          contentHash: questionnaire.contentHash,
        },
      };
      const contentHash = approvalReturn && current.revisionOperation === "CANCEL"
        ? current.contentHash
        : createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const revisionResult = await client.query<PromotionSummary>(
        `INSERT INTO promotion_revisions
          (id, promotion_id, workspace_id, revision_no, title, product_name,
             promotion_type, start_date, end_date, snapshot, content_hash, created_by,
             revision_operation, change_reason,
           panel_id, panel_revision_id, store_snapshot_sealed, questionnaire_mode,
           questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
           questionnaire_schema_version, questionnaire_content_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10::jsonb, $11, $12,
           $13, $14, $15, $16, false, $17, $18, $19, $20::jsonb, $21, $22)
         RETURNING id AS "revisionId", revision_no AS "revisionNo", title,
                   product_name AS "productName", promotion_type AS type,
                   start_date::text AS "startDate", end_date::text AS "endDate",
                   created_at AS "createdAt"`,
        [revisionId, promotionId, workspaceId, current.revisionNo + 1, title, productName,
          type, startDate, endDate, JSON.stringify(snapshot), contentHash, userId,
          revisionOperation, changeReason,
          panel?.panelId ?? null, panel?.panelRevisionId ?? null, questionnaire.mode,
          questionnaire.templateId, questionnaire.templateVersionId,
          questionnaire.definition ? JSON.stringify(questionnaire.definition) : null,
          questionnaire.schemaVersion, questionnaire.contentHash],
      );
      if (panel && snapshotStores.length) {
        if (panelWasProvided) {
          await client.query(
            `INSERT INTO promotion_revision_stores
               (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
                source_panel_revision_id, store_id, store_code, chain_id, chain_code,
                name, street, city, is_active, is_serviceable)
             SELECT member.workspace_id, $2, $3, member.panel_id, member.panel_revision_id,
                    member.store_id, member.store_code, member.chain_id, member.chain_code,
                    member.store_name, member.street, member.city, store.is_active, member.is_serviceable
               FROM store_panel_revision_stores member
               JOIN stores store ON store.id = member.store_id AND store.workspace_id = member.workspace_id
              WHERE member.workspace_id = $1 AND member.panel_id = $4 AND member.panel_revision_id = $5
              ORDER BY member.chain_code, member.store_code, member.store_id`,
            [workspaceId, promotionId, revisionId, panel.panelId, panel.panelRevisionId],
          );
        } else {
          await client.query(
            `INSERT INTO promotion_revision_stores
               (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
                source_panel_revision_id, store_id, store_code, chain_id, chain_code,
                name, street, city, is_active, is_serviceable)
                  SELECT snapshot.workspace_id, snapshot.promotion_id, $1, snapshot.source_panel_id,
                    snapshot.source_panel_revision_id, snapshot.store_id, snapshot.store_code,
                    snapshot.chain_id, snapshot.chain_code, snapshot.name, snapshot.street,
                    snapshot.city, snapshot.is_active, snapshot.is_serviceable
               FROM promotion_revision_stores snapshot
              WHERE snapshot.promotion_revision_id = $2
              ORDER BY snapshot.chain_code, snapshot.store_code, snapshot.store_id`,
            [revisionId, current.currentRevisionId],
          );
        }
      }
      const sealed = await client.query(
        `UPDATE promotion_revisions SET store_snapshot_sealed = true
          WHERE id = $1 AND store_snapshot_sealed = false RETURNING id`,
        [revisionId],
      );
      if (!sealed.rows[0]) throw new Error("Promotion store snapshot could not be sealed");
      const updated = await client.query(
        `UPDATE promotions SET current_revision_id = $1
          WHERE id = $2 AND workspace_id = $3 AND current_revision_id = $4 RETURNING id`,
        [revisionId, promotionId, workspaceId, current.currentRevisionId],
      );
      if (!updated.rows[0]) {
        throw new PromotionConflictError(
          "Promotion was updated by another user", current.currentRevisionId, current.revisionNo,
        );
      }
      return {
        ...revisionResult.rows[0],
        revisionOperation,
        changeReason,
        id: promotionId,
        workspaceId,
        code,
      };
  }

export async function createPromotion(
  db: Database,
  userId: string,
  input: PromotionInput,
): Promise<PromotionSummary> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspace = await requireWorkspaceAccess(client, userId, input.workspaceId, true);
    if (workspace.role !== "client_admin" && workspace.role !== "requester") {
      throw new WorkspaceAccessError("Workspace access denied");
    }

    const questionnaire = await resolveQuestionnaire(
      client, userId, workspace.id, input.type, input.questionnaire,
    );

    let panel: PanelRevisionSource | null = null;
    let storeSnapshot: Omit<PromotionStoreSnapshot, "promotionId" | "promotionRevisionId">[] = [];
    if (input.panelRevisionId) {
      const panelRevisionResult = await client.query<PanelRevisionSource>(
        `SELECT panel_id AS "panelId", id AS "panelRevisionId", workspace_id AS "workspaceId",
                panel_name AS "panelName", revision_no AS "revisionNo"
           FROM store_panel_revisions
          WHERE id = $1 AND workspace_id = $2 AND sealed_at IS NOT NULL
          FOR SHARE`,
        [input.panelRevisionId, workspace.id],
      );
      panel = panelRevisionResult.rows[0] ?? null;
      if (!panel) throw new WorkspaceAccessError("Workspace access denied");

      const stores = await client.query<Omit<PromotionStoreSnapshot, "promotionId" | "promotionRevisionId">>(
        `SELECT member.workspace_id AS "workspaceId", member.panel_id AS "sourcePanelId",
                member.panel_revision_id AS "sourcePanelRevisionId", member.store_id AS "storeId",
                member.store_code AS "storeCode", member.chain_id AS "chainId",
                member.chain_code AS "chainCode", member.store_name AS name,
                member.street, member.city, store.is_active AS "isActive",
                member.is_serviceable AS "isServiceable"
           FROM store_panel_revision_stores member
           JOIN stores store
             ON store.id = member.store_id AND store.workspace_id = member.workspace_id
          WHERE member.panel_revision_id = $1 AND member.panel_id = $2
            AND member.workspace_id = $3
          ORDER BY member.chain_code, member.store_code, member.store_id
          FOR SHARE OF store`,
        [panel.panelRevisionId, panel.panelId, workspace.id],
      );
      storeSnapshot = stores.rows;
      if (!input.acknowledgeUnserviceable && storeSnapshot.some((store) => !store.isServiceable)) {
        throw new PromotionValidationError(
          "Potvrďte, že chcete do akce zahrnout neservisovatelné prodejny.",
        );
      }
    }

    const promotionResult = await client.query<{
      id: string;
      promotion_code: string;
    }>(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by)
       VALUES ($1, $2, $3)
       RETURNING id, promotion_code`,
      [workspace.id, input.code, userId],
    );
    const promotion = promotionResult.rows[0];
    const promotionId = promotion.id;
    const revisionId = randomUUID();
    const snapshotStores = storeSnapshot.map((store) => ({
      ...store,
      promotionId,
      promotionRevisionId: revisionId,
    }));
    const snapshot = {
      schemaVersion: 1,
      code: promotion.promotion_code,
      title: input.title,
      productName: input.productName,
      type: input.type,
      startDate: input.startDate,
      endDate: input.endDate,
      panel: panel ? {
        panelId: panel.panelId,
        panelRevisionId: panel.panelRevisionId,
        name: panel.panelName,
        revisionNo: panel.revisionNo,
      } : null,
      stores: snapshotStores,
      questionnaire: {
        mode: questionnaire.mode,
        templateId: questionnaire.templateId,
        templateVersionId: questionnaire.templateVersionId,
        schemaVersion: questionnaire.schemaVersion,
        contentHash: questionnaire.contentHash,
      },
    };
    const snapshotJson = JSON.stringify(snapshot);
    const contentHash = createHash("sha256").update(snapshotJson).digest("hex");
    const revisionResult = await client.query<PromotionSummary>(
      `INSERT INTO promotion_revisions
        (id, promotion_id, workspace_id, revision_no, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by,
          revision_operation,
         panel_id, panel_revision_id, store_snapshot_sealed, questionnaire_mode,
         questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
         questionnaire_schema_version, questionnaire_content_hash)
             VALUES ($1, $2, $3, 1, $4, $5, $6, $7::date, $8::date, $9::jsonb, $10, $11,
               'CREATE', $12, $13, false, $14, $15, $16, $17::jsonb, $18, $19)
      RETURNING id AS "revisionId", revision_no AS "revisionNo", title,
                 product_name AS "productName", promotion_type AS type,
                 start_date::text AS "startDate", end_date::text AS "endDate",
                 created_at AS "createdAt"`,
      [revisionId, promotionId, workspace.id, input.title, input.productName, input.type,
        input.startDate, input.endDate, snapshotJson, contentHash, userId,
        panel?.panelId ?? null, panel?.panelRevisionId ?? null, questionnaire.mode,
        questionnaire.templateId, questionnaire.templateVersionId,
        questionnaire.definition ? JSON.stringify(questionnaire.definition) : null,
        questionnaire.schemaVersion, questionnaire.contentHash],
    );
    const revision = revisionResult.rows[0];
    if (panel && storeSnapshot.length) {
      await client.query(
        `INSERT INTO promotion_revision_stores
           (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
            source_panel_revision_id, store_id, store_code, chain_id, chain_code,
            name, street, city, is_active, is_serviceable)
         SELECT member.workspace_id, $2, $3, member.panel_id, member.panel_revision_id,
                member.store_id, member.store_code, member.chain_id, member.chain_code,
                member.store_name, member.street, member.city, store.is_active,
                member.is_serviceable
           FROM store_panel_revision_stores member
           JOIN stores store
             ON store.id = member.store_id AND store.workspace_id = member.workspace_id
          WHERE member.workspace_id = $1 AND member.panel_id = $4
            AND member.panel_revision_id = $5
          ORDER BY member.chain_code, member.store_code, member.store_id`,
        [workspace.id, promotionId, revision.revisionId, panel.panelId, panel.panelRevisionId],
      );
    }
    const sealed = await client.query(
      `UPDATE promotion_revisions SET store_snapshot_sealed = true
        WHERE id = $1 AND store_snapshot_sealed = false
        RETURNING id`,
      [revision.revisionId],
    );
    if (!sealed.rows[0]) throw new Error("Promotion store snapshot could not be sealed");
    await client.query(
      `UPDATE promotions SET current_revision_id = $1 WHERE id = $2 AND workspace_id = $3`,
      [revision.revisionId, promotion.id, workspace.id],
    );
    await client.query("COMMIT");
    return {
      ...revision,
      revisionOperation: "CREATE",
      changeReason: null,
      id: promotion.id,
      workspaceId: workspace.id,
      code: promotion.promotion_code,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function createPromotionCancellation(
  db: Database,
  userId: string,
  promotionId: string,
  input: z.infer<typeof promotionCancellationInputSchema>,
): Promise<PromotionSummary> {
  const parsed = promotionCancellationInputSchema.safeParse(input);
  if (!parsed.success) throw new PromotionValidationError("Zadejte důvod zrušení (alespoň 10 znaků).");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const promotionResult = await client.query<{
      workspaceId: string;
      currentRevisionId: string;
      revisionNo: number;
      currentOperation: "CREATE" | "CHANGE" | "CANCEL";
      acceptedRevisionId: string | null;
      acceptedRevisionNo: number | null;
      acceptedOperation: "CREATE" | "CHANGE" | "CANCEL" | null;
      code: string;
    }>(
      `SELECT promotion.workspace_id AS "workspaceId",
              current_revision.id AS "currentRevisionId",
              current_revision.revision_no AS "revisionNo",
              current_revision.revision_operation AS "currentOperation",
              promotion.accepted_revision_id AS "acceptedRevisionId",
              accepted_revision.revision_no AS "acceptedRevisionNo",
              accepted_revision.revision_operation AS "acceptedOperation",
              promotion.promotion_code AS code
         FROM promotions promotion
         JOIN promotion_revisions current_revision
           ON current_revision.id = promotion.current_revision_id
          AND current_revision.promotion_id = promotion.id
          AND current_revision.workspace_id = promotion.workspace_id
         LEFT JOIN promotion_revisions accepted_revision
           ON accepted_revision.id = promotion.accepted_revision_id
          AND accepted_revision.promotion_id = promotion.id
          AND accepted_revision.workspace_id = promotion.workspace_id
        WHERE promotion.id = $1
        FOR UPDATE OF promotion`,
      [promotionId],
    );
    const promotion = promotionResult.rows[0];
    if (!promotion) throw new PromotionNotFoundError("Promotion not found");
    const workspace = await requireWorkspaceAccess(client, userId, promotion.workspaceId, true);
    if (workspace.role !== "client_admin" && workspace.role !== "requester") {
      throw new PromotionForbiddenError("Workspace is read-only");
    }
    if (promotion.revisionNo !== parsed.data.expectedVersion) {
      throw new PromotionConflictError(
        "Promotion was updated by another user", promotion.currentRevisionId, promotion.revisionNo,
      );
    }
    if (!promotion.acceptedRevisionId || promotion.acceptedRevisionNo === null
      || promotion.acceptedOperation === "CANCEL") {
      throw new PromotionValidationError("Zrušit lze pouze akci s aktuálně účinnou agenturou přijatou revizí.");
    }
    const openWorkflows = await client.query(
      `SELECT 1 FROM approval_requests
        WHERE promotion_id = $1 AND status = 'IN_APPROVAL'
       UNION ALL
       SELECT 1 FROM agency_acceptances
        WHERE promotion_id = $1 AND status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION')
       LIMIT 1`,
      [promotionId],
    );
    if (openWorkflows.rows.length) {
      throw new PromotionValidationError("Akci nelze zrušit, dokud je jiný požadavek na schválení nebo přijetí otevřený.");
    }
    if (promotion.currentOperation === "CANCEL") {
      const currentWorkflow = await client.query(
        `SELECT 1 FROM approval_requests WHERE revision_id = $1
         UNION ALL
         SELECT 1 FROM agency_acceptances WHERE revision_id = $1
         LIMIT 1`,
        [promotion.currentRevisionId],
      );
      if (!currentWorkflow.rows.length) {
        const returnedCancellation = await client.query(
          `SELECT 1
             FROM promotion_revisions previous_revision
             JOIN approval_requests request
               ON request.revision_id = previous_revision.id
              AND request.promotion_id = previous_revision.promotion_id
              AND request.workspace_id = previous_revision.workspace_id
            WHERE previous_revision.promotion_id = $1
              AND previous_revision.workspace_id = $2
              AND previous_revision.revision_no = $3
              AND previous_revision.revision_operation = 'CANCEL'
              AND request.status = 'RETURNED'
            LIMIT 1`,
          [promotionId, promotion.workspaceId, promotion.revisionNo - 1],
        );
        if (!returnedCancellation.rows.length) {
          throw new PromotionValidationError("Návrh zrušení již čeká na odeslání nebo rozhodnutí.");
        }
      }
    }

    const accepted = await client.query<{
      title: string;
      productName: string;
      type: string;
      startDate: string;
      endDate: string;
      snapshot: unknown;
      contentHash: string;
      createdBy: string;
      panelId: string | null;
      panelRevisionId: string | null;
      questionnaireMode: "UNCONFIGURED" | "NONE" | "TEMPLATE";
      questionnaireTemplateId: string | null;
      questionnaireVersionId: string | null;
      questionnaireSnapshot: unknown | null;
      questionnaireSchemaVersion: number | null;
      questionnaireContentHash: string | null;
    }>(
      `SELECT title, product_name AS "productName", promotion_type AS type,
              start_date::text AS "startDate", end_date::text AS "endDate",
              snapshot, content_hash AS "contentHash", created_by AS "createdBy",
              panel_id AS "panelId", panel_revision_id AS "panelRevisionId",
              questionnaire_mode AS "questionnaireMode",
              questionnaire_template_id AS "questionnaireTemplateId",
              questionnaire_template_version_id AS "questionnaireVersionId",
              questionnaire_snapshot AS "questionnaireSnapshot",
              questionnaire_schema_version AS "questionnaireSchemaVersion",
              questionnaire_content_hash AS "questionnaireContentHash"
         FROM promotion_revisions
        WHERE id = $1 AND promotion_id = $2 AND workspace_id = $3
        FOR SHARE`,
      [promotion.acceptedRevisionId, promotionId, promotion.workspaceId],
    );
    const effective = accepted.rows[0];
    if (!effective) throw new PromotionValidationError("Účinná přijatá revize již není dostupná.");

    const revisionId = randomUUID();
    const revision = await client.query<PromotionSummary>(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
          start_date, end_date, snapshot, content_hash, created_by, revision_operation, change_reason,
          panel_id, panel_revision_id, store_snapshot_sealed, questionnaire_mode,
          questionnaire_template_id, questionnaire_template_version_id, questionnaire_snapshot,
          questionnaire_schema_version, questionnaire_content_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10::jsonb, $11, $12,
               'CANCEL', $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21, $22)
       RETURNING id AS "revisionId", revision_no AS "revisionNo", title,
                 product_name AS "productName", promotion_type AS type,
                 start_date::text AS "startDate", end_date::text AS "endDate",
                 revision_operation AS "revisionOperation", change_reason AS "changeReason",
                 created_at AS "createdAt"`,
      [revisionId, promotionId, promotion.workspaceId, promotion.revisionNo + 1,
        effective.title, effective.productName, effective.type, effective.startDate, effective.endDate,
        JSON.stringify(effective.snapshot), effective.contentHash, userId, parsed.data.reason,
        effective.panelId, effective.panelRevisionId, effective.panelId ? false : true,
        effective.questionnaireMode, effective.questionnaireTemplateId, effective.questionnaireVersionId,
        effective.questionnaireSnapshot === null ? null : JSON.stringify(effective.questionnaireSnapshot),
        effective.questionnaireSchemaVersion, effective.questionnaireContentHash],
    );
    await client.query(
      `INSERT INTO promotion_revision_stores
         (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
          source_panel_revision_id, store_id, store_code, chain_id, chain_code,
          name, street, city, is_active, is_serviceable)
       SELECT workspace_id, promotion_id, $1, source_panel_id, source_panel_revision_id,
              store_id, store_code, chain_id, chain_code, name, street, city, is_active, is_serviceable
         FROM promotion_revision_stores
        WHERE promotion_revision_id = $2
        ORDER BY chain_code, store_code, store_id`,
      [revisionId, promotion.acceptedRevisionId],
    );
    const sealed = await client.query(
      `UPDATE promotion_revisions SET store_snapshot_sealed = true
        WHERE id = $1 AND store_snapshot_sealed = false RETURNING id`,
      [revisionId],
    );
    if (effective.panelId && !sealed.rows[0]) throw new Error("Cancellation store snapshot could not be sealed");
    const updated = await client.query(
      `UPDATE promotions SET current_revision_id = $1
        WHERE id = $2 AND workspace_id = $3 AND current_revision_id = $4 RETURNING id`,
      [revisionId, promotionId, promotion.workspaceId, promotion.currentRevisionId],
    );
    if (!updated.rows[0]) {
      throw new PromotionConflictError(
        "Promotion was updated by another user", promotion.currentRevisionId, promotion.revisionNo,
      );
    }
    await client.query("COMMIT");
    return {
      ...revision.rows[0],
      id: promotionId,
      workspaceId: promotion.workspaceId,
      code: promotion.code,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}