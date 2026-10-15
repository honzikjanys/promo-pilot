import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";
import {
  questionnaireDefinitionSchema,
  promotionTypes,
} from "@/lib/questionnaire-definition";
import type { QuestionnaireDefinition } from "@/lib/questionnaire-definition";

export { questionnaireConditionSchema, questionnaireDefinitionSchema, promotionTypes } from "@/lib/questionnaire-definition";
export type { QuestionnaireCondition, QuestionnaireDefinition } from "@/lib/questionnaire-definition";

export const createQuestionnaireSchema = z.object({
  workspaceId: z.uuid(),
  key: z.string().trim().min(1).max(100).regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().trim().min(1).max(200),
  definition: questionnaireDefinitionSchema,
}).strict();

export const createQuestionnaireVersionSchema = z.object({ workspaceId: z.uuid() }).strict();
export const updateQuestionnaireVersionSchema = z.object({
  expectedVersion: z.number().int().positive(),
  definition: questionnaireDefinitionSchema,
}).strict();
export const publishQuestionnaireVersionSchema = z.object({ expectedVersion: z.number().int().positive() }).strict();

export const questionnaireMappingInputSchema = z.discriminatedUnion("mode", [
  z.object({
    workspaceId: z.uuid(),
    promotionType: z.enum(promotionTypes),
    mode: z.literal("TEMPLATE"),
    templateId: z.uuid(),
    templateVersionId: z.uuid(),
  }).strict(),
  z.object({ workspaceId: z.uuid(), promotionType: z.enum(promotionTypes), mode: z.literal("NONE") }).strict(),
  z.object({ workspaceId: z.uuid(), promotionType: z.enum(promotionTypes), mode: z.literal("INHERIT") }).strict(),
]);

export class QuestionnaireAccessError extends Error {}
export class QuestionnaireForbiddenError extends Error {}
export class QuestionnaireNotFoundError extends Error {}
export class QuestionnaireValidationError extends Error {}
export class QuestionnaireConflictError extends Error {}

interface Membership {
  role: "client_admin" | "requester" | "reader" | "approver";
}

interface TemplateVersionRow {
  id: string;
  versionNo: number;
  status: "DRAFT" | "PUBLISHED";
  schemaVersion: number;
  definition: QuestionnaireDefinition;
  contentHash: string;
  lockVersion: number;
  createdBy: string;
  createdAt: Date;
  publishedAt: Date | null;
}

export interface QuestionnaireTemplate {
  id: string;
  key: string;
  name: string;
  scope: "AGENCY" | "WORKSPACE";
  workspaceId: string | null;
  createdBy: string;
  createdAt: Date;
  versions: Array<Omit<TemplateVersionRow, "definition">>;
}

export interface EffectiveQuestionnaireMapping {
  configured: boolean;
  source: "WORKSPACE" | "AGENCY" | null;
  mode: "TEMPLATE" | "NONE" | null;
  promotionType: (typeof promotionTypes)[number];
  templateId: string | null;
  templateKey: string | null;
  templateName: string | null;
  templateVersionId: string | null;
  versionNo: number | null;
}

export interface PublishedQuestionnaireOption {
  templateId: string;
  templateKey: string;
  templateName: string;
  templateScope: "AGENCY" | "WORKSPACE";
  versionId: string;
  versionNo: number;
  schemaVersion: number;
  contentHash: string;
  definition: QuestionnaireDefinition;
}

export interface QuestionnaireVersionDetails {
  id: string;
  templateId: string;
  templateKey: string;
  templateName: string;
  scope: "AGENCY" | "WORKSPACE";
  workspaceId: string | null;
  versionNo: number;
  status: "DRAFT" | "PUBLISHED";
  schemaVersion: number;
  definition: QuestionnaireDefinition;
  contentHash: string;
  lockVersion: number;
  createdAt: Date;
  publishedAt: Date | null;
}

async function requireMembership(
  db: Queryable,
  userId: string,
  workspaceId: string,
  lock = false,
): Promise<Membership> {
  const result = await db.query<Membership>(
    `SELECT role FROM memberships
      WHERE user_id = $1 AND workspace_id = $2 ${lock ? "FOR SHARE" : ""}`,
    [userId, workspaceId],
  );
  if (!result.rows[0]) throw new QuestionnaireAccessError("Workspace access denied");
  return result.rows[0];
}

function requireAdmin(membership: Membership): void {
  if (membership.role !== "client_admin") throw new QuestionnaireForbiddenError("Workspace administration required");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const objectValue = value as Record<string, unknown>;
    return `{${Object.keys(objectValue).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(objectValue[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function questionnaireContentHash(definition: QuestionnaireDefinition | unknown): string {
  const parsed = questionnaireDefinitionSchema.parse(definition);
  return createHash("sha256").update(canonicalJson(parsed)).digest("hex");
}

async function inTransaction<T>(db: Database, run: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listQuestionnaires(
  db: Queryable,
  userId: string,
  workspaceId: string,
): Promise<QuestionnaireTemplate[]> {
  await requireMembership(db, userId, workspaceId);
  const result = await db.query<QuestionnaireTemplate>(
    `SELECT t.id, t.template_key AS key, t.name, t.scope,
            t.workspace_id AS "workspaceId", t.created_by AS "createdBy",
            t.created_at AS "createdAt",
            COALESCE(jsonb_agg(jsonb_build_object(
              'id', v.id, 'versionNo', v.version_no, 'status', v.status,
              'schemaVersion', v.schema_version,
              'contentHash', v.content_hash, 'lockVersion', v.lock_version,
              'createdBy', v.created_by, 'createdAt', v.created_at, 'publishedAt', v.published_at
            ) ORDER BY v.version_no DESC) FILTER (
              WHERE v.id IS NOT NULL AND (t.scope <> 'AGENCY' OR v.status = 'PUBLISHED')
            ), '[]'::jsonb) AS versions
       FROM questionnaire_templates t
       LEFT JOIN questionnaire_template_versions v ON v.template_id = t.id
      WHERE (t.scope = 'AGENCY' AND EXISTS (
            SELECT 1 FROM questionnaire_template_versions published
             WHERE published.template_id = t.id AND published.status = 'PUBLISHED'
           ))
        OR (t.scope = 'WORKSPACE' AND t.workspace_id = $1)
      GROUP BY t.id
      ORDER BY t.scope, t.name, t.id`,
    [workspaceId],
  );
  return result.rows;
}

export async function getQuestionnaireVersion(
  db: Queryable,
  userId: string,
  workspaceId: string,
  versionId: string,
): Promise<QuestionnaireVersionDetails> {
  await requireMembership(db, userId, workspaceId);
  const result = await db.query<QuestionnaireVersionDetails>(
    `SELECT v.id, t.id AS "templateId", t.template_key AS "templateKey", t.name AS "templateName",
            t.scope, t.workspace_id AS "workspaceId", v.version_no AS "versionNo", v.status,
            v.schema_version AS "schemaVersion", v.definition, v.content_hash AS "contentHash",
            v.lock_version AS "lockVersion", v.created_at AS "createdAt", v.published_at AS "publishedAt"
       FROM questionnaire_template_versions v
       JOIN questionnaire_templates t ON t.id = v.template_id
      WHERE v.id = $1 AND (
        (t.scope = 'AGENCY' AND v.status = 'PUBLISHED')
        OR (t.scope = 'WORKSPACE' AND t.workspace_id = $2)
      )`,
    [versionId, workspaceId],
  );
  const version = result.rows[0];
  if (!version) throw new QuestionnaireNotFoundError("Questionnaire version not found");
  return { ...version, definition: questionnaireDefinitionSchema.parse(version.definition) };
}

export async function listPublishedQuestionnaireOptions(
  db: Queryable,
  userId: string,
  workspaceId: string,
): Promise<PublishedQuestionnaireOption[]> {
  await requireMembership(db, userId, workspaceId);
  const result = await db.query<PublishedQuestionnaireOption>(
    `SELECT t.id AS "templateId", t.template_key AS "templateKey", t.name AS "templateName",
            t.scope AS "templateScope", v.id AS "versionId", v.version_no AS "versionNo",
            v.schema_version AS "schemaVersion", v.content_hash AS "contentHash",
            v.definition
       FROM questionnaire_templates t
       JOIN questionnaire_template_versions v ON v.template_id = t.id
      WHERE v.status = 'PUBLISHED'
        AND (t.scope = 'AGENCY' OR t.workspace_id = $1)
      ORDER BY t.scope, t.name, v.version_no DESC, v.id`,
    [workspaceId],
  );
  return result.rows.map((option) => ({
    ...option,
    definition: questionnaireDefinitionSchema.parse(option.definition),
  }));
}

export async function createQuestionnaire(
  db: Database,
  userId: string,
  input: z.infer<typeof createQuestionnaireSchema>,
): Promise<{ templateId: string; versionId: string; versionNo: number; contentHash: string }> {
  const definition = questionnaireDefinitionSchema.parse(input.definition);
  const contentHash = questionnaireContentHash(definition);
  return inTransaction(db, async (client) => {
    const membership = await requireMembership(client, userId, input.workspaceId, true);
    requireAdmin(membership);
    const template = await client.query<{ id: string }>(
      `INSERT INTO questionnaire_templates (template_key, name, scope, workspace_id, created_by)
       VALUES ($1, $2, 'WORKSPACE', $3, $4) RETURNING id`,
      [input.key, input.name, input.workspaceId, userId],
    );
    const version = await client.query<{ id: string }>(
      `INSERT INTO questionnaire_template_versions
         (template_id, version_no, schema_version, definition, content_hash, created_by)
       VALUES ($1, 1, 1, $2::jsonb, $3, $4) RETURNING id`,
      [template.rows[0].id, JSON.stringify(definition), contentHash, userId],
    );
    return { templateId: template.rows[0].id, versionId: version.rows[0].id, versionNo: 1, contentHash };
  });
}

export async function createQuestionnaireVersion(
  db: Database,
  userId: string,
  templateId: string,
  workspaceId: string,
): Promise<{ id: string; versionNo: number; lockVersion: number }> {
  return inTransaction(db, async (client) => {
    const membership = await requireMembership(client, userId, workspaceId, true);
    requireAdmin(membership);
    const template = await client.query<{ id: string }>(
      `SELECT id FROM questionnaire_templates
        WHERE id = $1 AND scope = 'WORKSPACE' AND workspace_id = $2 FOR UPDATE`,
      [templateId, workspaceId],
    );
    if (!template.rows[0]) throw new QuestionnaireNotFoundError("Template not found");
    const latest = await client.query<{ versionNo: number; definition: QuestionnaireDefinition }>(
      `SELECT version_no AS "versionNo", definition
         FROM questionnaire_template_versions WHERE template_id = $1
        ORDER BY version_no DESC LIMIT 1`,
      [templateId],
    );
    if (!latest.rows[0]) throw new QuestionnaireNotFoundError("Template version not found");
    const versionNo = Number(latest.rows[0].versionNo) + 1;
    const definition = questionnaireDefinitionSchema.parse(latest.rows[0].definition);
    const version = await client.query<{ id: string }>(
      `INSERT INTO questionnaire_template_versions
         (template_id, version_no, schema_version, definition, content_hash, created_by)
       VALUES ($1, $2, 1, $3::jsonb, $4, $5) RETURNING id`,
      [templateId, versionNo, JSON.stringify(definition), questionnaireContentHash(definition), userId],
    );
    return { id: version.rows[0].id, versionNo, lockVersion: 1 };
  });
}

async function authorizedWorkspaceDraft(
  client: Queryable,
  userId: string,
  versionId: string,
  lock: boolean,
): Promise<TemplateVersionRow & { workspaceId: string }> {
  const version = await client.query<TemplateVersionRow & { workspaceId: string | null; scope: string }>(
    `SELECT v.id, v.version_no AS "versionNo", v.status,
            v.schema_version AS "schemaVersion", v.definition,
            v.content_hash AS "contentHash", v.lock_version AS "lockVersion",
            v.created_by AS "createdBy", v.created_at AS "createdAt",
            v.published_at AS "publishedAt", t.workspace_id AS "workspaceId", t.scope
       FROM questionnaire_template_versions v
       JOIN questionnaire_templates t ON t.id = v.template_id
      WHERE v.id = $1 ${lock ? "FOR UPDATE OF v" : ""}`,
    [versionId],
  );
  const row = version.rows[0];
  if (!row || row.scope !== "WORKSPACE" || row.workspaceId === null) {
    throw new QuestionnaireNotFoundError("Template version not found");
  }
  let membership: Membership;
  try {
    membership = await requireMembership(client, userId, row.workspaceId, true);
  } catch (error) {
    if (error instanceof QuestionnaireAccessError) throw new QuestionnaireNotFoundError("Template version not found");
    throw error;
  }
  requireAdmin(membership);
  if (row.status !== "DRAFT") throw new QuestionnaireConflictError("Only draft versions can be changed");
  return { ...row, workspaceId: row.workspaceId };
}

export async function updateQuestionnaireVersion(
  db: Database,
  userId: string,
  versionId: string,
  input: z.infer<typeof updateQuestionnaireVersionSchema>,
): Promise<{ lockVersion: number; contentHash: string }> {
  const definition = questionnaireDefinitionSchema.parse(input.definition);
  const contentHash = questionnaireContentHash(definition);
  return inTransaction(db, async (client) => {
    const current = await authorizedWorkspaceDraft(client, userId, versionId, true);
    if (current.lockVersion !== input.expectedVersion) {
      throw new QuestionnaireConflictError("Questionnaire version changed");
    }
    const updated = await client.query<{ lockVersion: number }>(
      `UPDATE questionnaire_template_versions
          SET definition = $1::jsonb, content_hash = $2, lock_version = lock_version + 1
        WHERE id = $3 AND status = 'DRAFT' AND lock_version = $4
        RETURNING lock_version AS "lockVersion"`,
      [JSON.stringify(definition), contentHash, versionId, input.expectedVersion],
    );
    if (!updated.rows[0]) throw new QuestionnaireConflictError("Questionnaire version changed");
    return { lockVersion: updated.rows[0].lockVersion, contentHash };
  });
}

export async function publishQuestionnaireVersion(
  db: Database,
  userId: string,
  versionId: string,
  expectedVersion: number,
): Promise<{ lockVersion: number; contentHash: string; publishedAt: Date }> {
  return inTransaction(db, async (client) => {
    const current = await authorizedWorkspaceDraft(client, userId, versionId, true);
    if (current.lockVersion !== expectedVersion) {
      throw new QuestionnaireConflictError("Questionnaire version changed");
    }
    const definition = questionnaireDefinitionSchema.parse(current.definition);
    const contentHash = questionnaireContentHash(definition);
    const published = await client.query<{ lockVersion: number; publishedAt: Date }>(
      `UPDATE questionnaire_template_versions
          SET status = 'PUBLISHED', published_at = now(), content_hash = $1,
              lock_version = lock_version + 1
        WHERE id = $2 AND status = 'DRAFT' AND lock_version = $3
        RETURNING lock_version AS "lockVersion", published_at AS "publishedAt"`,
      [contentHash, versionId, expectedVersion],
    );
    if (!published.rows[0]) throw new QuestionnaireConflictError("Questionnaire version changed");
    return { ...published.rows[0], contentHash };
  });
}

export async function getEffectiveQuestionnaireMapping(
  db: Queryable,
  userId: string,
  workspaceId: string,
  promotionType: (typeof promotionTypes)[number],
): Promise<EffectiveQuestionnaireMapping> {
  await requireMembership(db, userId, workspaceId);
  const result = await db.query<{
    source: "WORKSPACE" | "AGENCY";
    mode: "TEMPLATE" | "NONE";
    templateId: string | null;
    templateKey: string | null;
    templateName: string | null;
    templateVersionId: string | null;
    versionNo: number | null;
  }>(
    `SELECT CASE WHEN m.workspace_id IS NULL THEN 'AGENCY' ELSE 'WORKSPACE' END AS source,
            m.mapping_mode AS mode, m.template_id AS "templateId",
            t.template_key AS "templateKey", t.name AS "templateName",
            m.template_version_id AS "templateVersionId", v.version_no AS "versionNo"
       FROM questionnaire_type_mappings m
       LEFT JOIN questionnaire_templates t ON t.id = m.template_id
       LEFT JOIN questionnaire_template_versions v ON v.id = m.template_version_id
      WHERE m.promotion_type = $2 AND (m.workspace_id = $1 OR m.workspace_id IS NULL)
      ORDER BY (m.workspace_id IS NOT NULL) DESC LIMIT 1`,
    [workspaceId, promotionType],
  );
  const mapping = result.rows[0];
  if (!mapping) {
    return {
      configured: false, source: null, mode: null, promotionType,
      templateId: null, templateKey: null, templateName: null,
      templateVersionId: null, versionNo: null,
    };
  }
  return { configured: true, ...mapping, promotionType };
}

export async function setQuestionnaireMapping(
  db: Database,
  userId: string,
  input: z.infer<typeof questionnaireMappingInputSchema>,
): Promise<void> {
  await inTransaction(db, async (client) => {
    const membership = await requireMembership(client, userId, input.workspaceId, true);
    requireAdmin(membership);
    if (input.mode === "INHERIT") {
      await client.query(
        `DELETE FROM questionnaire_type_mappings
          WHERE workspace_id = $1 AND promotion_type = $2`,
        [input.workspaceId, input.promotionType],
      );
      return;
    }
    let templateId: string | null = null;
    let templateVersionId: string | null = null;
    if (input.mode === "TEMPLATE") {
      const target = await client.query<{ id: string }>(
        `SELECT t.id
           FROM questionnaire_templates t
           JOIN questionnaire_template_versions v ON v.template_id = t.id
          WHERE t.id = $1 AND v.id = $2 AND v.status = 'PUBLISHED'
            AND (t.scope = 'AGENCY' OR (t.scope = 'WORKSPACE' AND t.workspace_id = $3))`,
        [input.templateId, input.templateVersionId, input.workspaceId],
      );
      if (!target.rows[0]) throw new QuestionnaireNotFoundError("Published questionnaire version not found");
      templateId = input.templateId;
      templateVersionId = input.templateVersionId;
    }
    await client.query(
      `INSERT INTO questionnaire_type_mappings
         (workspace_id, promotion_type, mapping_mode, template_id, template_version_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (workspace_id, promotion_type) WHERE workspace_id IS NOT NULL
       DO UPDATE SET mapping_mode = EXCLUDED.mapping_mode,
                     template_id = EXCLUDED.template_id,
                     template_version_id = EXCLUDED.template_version_id,
                     created_by = EXCLUDED.created_by`,
      [input.workspaceId, input.promotionType, input.mode, templateId, templateVersionId, userId],
    );
  });
}