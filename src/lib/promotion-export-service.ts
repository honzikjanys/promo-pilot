import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { z } from "zod";
import type { Database, Queryable, TransactionClient } from "@/lib/db-types";
import { getAgencyRole } from "@/lib/agency-service";
import { questionnaireDefinitionSchema } from "@/lib/questionnaire-definition";

export const exportProfileKeys = ["PROMOPILOT_CANONICAL", "REFERENCE_PROMOPLAN_UNVERIFIED"] as const;
export const exportArtifactMimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const exportListInputSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export const generateExportInputSchema = z.object({
  acceptanceId: z.uuid(),
  profileKey: z.enum(exportProfileKeys),
  profileVersion: z.number().int().positive(),
}).strict();

export const confirmExportInputSchema = z.object({
  expectedStatus: z.literal("DOWNLOADED"),
  note: z.string().trim().max(2000).optional(),
  reference: z.string().trim().max(160).optional(),
}).strict();

export type ExportBatchStatus = "GENERATED" | "DOWNLOADED" | "UPLOAD_CONFIRMED" | "FAILED";

export interface ExportProfileSummary {
  profileKey: (typeof exportProfileKeys)[number];
  displayName: string;
  version: number;
  schemaVersion: number;
  format: "XLSX";
  sheetNames: string[];
  capabilities: unknown;
  verified: boolean;
  available: boolean;
  generatable: boolean;
}

export interface ExportBatchSummary {
  id: string;
  workspaceId: string;
  promotionId: string;
  revisionId: string;
  promotionCode: string;
  revisionNo: number;
  profileKey: (typeof exportProfileKeys)[number];
  profileName: string;
  profileVersion: number;
  operation: "CREATE" | "CHANGE" | "CANCEL";
  status: ExportBatchStatus;
  requestedBy: string;
  createdAt: Date;
  downloadedAt: Date | null;
  confirmedAt: Date | null;
  confirmationNote: string | null;
  confirmationReference: string | null;
  filename: string;
  mimeType: string;
  sha256: string;
}

export class ExportNotFoundError extends Error {}
export class ExportForbiddenError extends Error {}
export class ExportValidationError extends Error {}
export class ExportCapabilityError extends Error {}
export class ExportEligibilityError extends Error {}
export class ExportConflictError extends Error {
  constructor(readonly currentStatus: ExportBatchStatus) {
    super("Export batch state changed");
  }
}

interface ProfileSheet {
  name: string;
  columns: { key: string; type: "text" | "boolean" }[];
}

interface ExportPayload {
  workspaceId: string;
  promotionId: string;
  revisionId: string;
  revisionNo: number;
  promotionCode: string;
  operation: "CREATE" | "CHANGE" | "CANCEL";
  reason: string | null;
  title: string;
  productName: string;
  promotionType: string;
  startDate: string;
  endDate: string;
  revisionSnapshot: unknown;
  questionnaireMode: string;
  questionnaireVersionId: string | null;
  questionnaireSchemaVersion: number | null;
  questionnaireContentHash: string | null;
  questionnaireSnapshot: unknown;
  stores: {
    chainId: string;
    chainCode: string;
    storeId: string;
    storeCode: string;
    name: string;
    street: string | null;
    city: string | null;
    isActive: boolean;
    isServiceable: boolean;
  }[];
}

const profileDefinitionSchema = z.object({
  sheets: z.array(z.object({
    name: z.string().min(1),
    columns: z.array(z.object({
      key: z.string().min(1),
      type: z.enum(["text", "boolean"]),
    }).strict()).min(1),
  }).strict()).length(2),
}).strict();

function jsonText(value: unknown): string {
  return value === null || value === undefined ? "" : JSON.stringify(value);
}

function safeRevisionSnapshot(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return {};
  const source = snapshot as Record<string, unknown>;
  const select = (value: unknown, keys: string[]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, record[key]]));
  };
  return {
    ...Object.fromEntries(
      ["schemaVersion", "code", "title", "productName", "type", "startDate", "endDate"]
        .filter((key) => key in source)
        .map((key) => [key, source[key]]),
    ),
    panel: select(source.panel, ["panelId", "panelRevisionId", "name", "revisionNo"]),
    questionnaire: select(source.questionnaire, [
      "mode", "templateId", "templateVersionId", "schemaVersion", "contentHash",
    ]),
  };
}

function exportRows(payload: ExportPayload): Record<string, string | boolean>[] {
  const promotionRow: Record<string, string | boolean> = {
    promotion_id: payload.promotionId,
    revision_id: payload.revisionId,
    revision_no: String(payload.revisionNo),
    promotion_code: payload.promotionCode,
    operation: payload.operation,
    reason: payload.reason ?? "",
    title: payload.title,
    product_name: payload.productName,
    promotion_type: payload.promotionType,
    start_date: payload.startDate,
    end_date: payload.endDate,
    revision_snapshot_json: jsonText(payload.revisionSnapshot),
    questionnaire_mode: payload.questionnaireMode,
    questionnaire_version_id: payload.questionnaireVersionId ?? "",
    questionnaire_schema_version: payload.questionnaireSchemaVersion === null
      ? ""
      : String(payload.questionnaireSchemaVersion),
    questionnaire_content_hash: payload.questionnaireContentHash ?? "",
    questionnaire_snapshot_json: jsonText(payload.questionnaireSnapshot),
  };
  const storeRows = payload.stores.map((store) => ({
    promotion_id: payload.promotionId,
    revision_id: payload.revisionId,
    chain_id: store.chainId,
    chain_code: store.chainCode,
    store_id: store.storeId,
    store_code: store.storeCode,
    store_name: store.name,
    street: store.street ?? "",
    city: store.city ?? "",
    is_active_at_action: store.isActive,
    is_serviceable_at_action: store.isServiceable,
  }));
  return [promotionRow, ...storeRows];
}

async function createWorkbook(
  definition: z.infer<typeof profileDefinitionSchema>,
  payload: ExportPayload,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  if (!payload.stores.length || payload.stores.length > 10_000) {
    throw new ExportValidationError("Export vyžaduje 1 až 10 000 zmrazených prodejen.");
  }
  workbook.creator = "PromoPilot";
  workbook.lastModifiedBy = "PromoPilot";
  const [revisionSheet, storeSheet] = definition.sheets as [ProfileSheet, ProfileSheet];
  const rows = exportRows(payload);
  const sheetValues = [
    [revisionSheet, rows[0]!],
    [storeSheet, ...rows.slice(1)],
  ] as const;

  let textBytes = 0;
  for (const [sheet, ...rows] of sheetValues) {
    const worksheet = workbook.addWorksheet(sheet.name);
    worksheet.addRow(sheet.columns.map((column) => column.key));
    for (const rowData of rows) {
      const row = worksheet.addRow([]);
      sheet.columns.forEach((column, index) => {
        const cell = row.getCell(index + 1);
        const value = rowData[column.key];
        if (column.type === "boolean") {
          cell.value = typeof value === "boolean" ? value : false;
        } else {
          const text = value === null || value === undefined ? "" : String(value);
          if (text.length > 32_767 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text)) {
            throw new ExportValidationError(`Pole ${column.key} nelze bezeztrátově zapsat do XLSX (limit 32 767 znaků UTF-16 nebo neplatné XML znaky).`);
          }
          textBytes += Buffer.byteLength(text, "utf8");
          if (textBytes > 10 * 1024 * 1024) {
            throw new ExportValidationError("Text exportu překračuje limit 10 MiB.");
          }
          cell.value = text;
          cell.numFmt = "@";
        }
      });
    }
    worksheet.views = [{ state: "frozen", ySplit: 1 }];
    worksheet.getRow(1).font = { bold: true };
    sheet.columns.forEach((column, index) => {
      worksheet.getColumn(index + 1).width = Math.min(48, Math.max(16, column.key.length + 3));
    });
  }

  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  if (bytes.byteLength > 10 * 1024 * 1024) {
    throw new ExportValidationError("Export překračuje limit 10 MiB.");
  }
  const check = new ExcelJS.Workbook();
  try {
    await check.xlsx.load(Uint8Array.from(bytes).buffer);
  } catch {
    throw new ExportValidationError("Vytvořený XLSX nelze bezeztrátově načíst; dávka nebyla uložena.");
  }
  for (const worksheet of workbook.worksheets) {
    const restored = check.getWorksheet(worksheet.name);
    worksheet.eachRow((row, rowNumber) => row.eachCell((cell, columnNumber) => {
      if (restored?.getCell(rowNumber, columnNumber).value !== cell.value) {
        throw new ExportValidationError("XLSX nelze bezeztrátově ověřit; zkraťte dlouhé texty obsahující speciální Unicode znaky.");
      }
    }));
  }
  return bytes;
}

function safeFilename(promotionCode: string, revisionNo: number): string {
  const slug = promotionCode.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "promotion";
  return `promopilot_${slug}_r${revisionNo}_canonical_v1.xlsx`;
}

async function requireCoordinatorAssignment(db: Queryable, userId: string): Promise<void> {
  const role = await getAgencyRole(db, userId);
  if (!role) throw new ExportNotFoundError("Agency membership not found");
  if (role !== "agency_coordinator") {
    throw new ExportForbiddenError("Export access requires an assigned agency coordinator");
  }
  const assignment = await db.query(
    `SELECT 1 FROM agency_workspace_assignments assignment
      WHERE assignment.coordinator_user_id = $1
        AND assignment.coordinator_role = 'agency_coordinator'
      LIMIT 1`,
    [userId],
  );
  if (!assignment.rows.length) throw new ExportNotFoundError("Assigned workspace not found");
}

export async function listAgencyExportData(
  db: Queryable,
  userId: string,
  input: { page?: number; pageSize?: number } = {},
): Promise<{ profiles: ExportProfileSummary[]; batches: ExportBatchSummary[]; page: number; hasMore: boolean }> {
  const parsed = exportListInputSchema.safeParse(input);
  if (!parsed.success) throw new ExportValidationError("Neplatná stránka historie exportů.");
  const { page, pageSize } = parsed.data;
  await requireCoordinatorAssignment(db, userId);
  const [profiles, batches] = await Promise.all([
    db.query<ExportProfileSummary>(
      `SELECT profile.profile_key AS "profileKey", profile.display_name AS "displayName",
              version.version_no AS version, version.schema_version AS "schemaVersion",
              version.format, version.sheet_names AS "sheetNames", version.capabilities,
              version.verified, version.available, version.generatable
         FROM export_profile_versions version
         JOIN export_profiles profile ON profile.id = version.profile_id
        ORDER BY profile.profile_key, version.version_no DESC`,
    ),
    db.query<ExportBatchSummary>(
      `SELECT batch.id, batch.workspace_id AS "workspaceId", batch.promotion_id AS "promotionId",
              batch.revision_id AS "revisionId", promotion.promotion_code AS "promotionCode",
              revision.revision_no AS "revisionNo", profile.profile_key AS "profileKey",
              profile.display_name AS "profileName", profile_version.version_no AS "profileVersion",
              batch.operation, batch.status, batch.requesting_actor_id AS "requestedBy",
              batch.created_at AS "createdAt", batch.downloaded_at AS "downloadedAt",
              batch.confirmed_at AS "confirmedAt", batch.confirmation_note AS "confirmationNote",
              batch.confirmation_reference AS "confirmationReference",
              batch.artifact_filename AS filename, batch.artifact_mime_type AS "mimeType",
              batch.artifact_sha256 AS sha256
         FROM export_batches batch
         JOIN agency_workspace_assignments assignment
           ON assignment.workspace_id = batch.workspace_id
          AND assignment.coordinator_user_id = $1
          AND assignment.coordinator_role = 'agency_coordinator'
         JOIN agency_memberships membership
           ON membership.user_id = assignment.coordinator_user_id
          AND membership.role = 'agency_coordinator'
         JOIN promotions promotion
           ON promotion.id = batch.promotion_id AND promotion.workspace_id = batch.workspace_id
         JOIN promotion_revisions revision
           ON revision.id = batch.revision_id
          AND revision.promotion_id = batch.promotion_id
          AND revision.workspace_id = batch.workspace_id
         JOIN export_profile_versions profile_version ON profile_version.id = batch.profile_version_id
         JOIN export_profiles profile ON profile.id = profile_version.profile_id
        ORDER BY batch.created_at DESC, batch.id LIMIT $2 OFFSET $3`,
      [userId, pageSize + 1, (page - 1) * pageSize],
    ),
  ]);
  return { profiles: profiles.rows, batches: batches.rows.slice(0, pageSize), page, hasMore: batches.rows.length > pageSize };
}

async function loadExportPayload(
  client: TransactionClient,
  acceptanceId: string,
  userId: string,
): Promise<ExportPayload> {
  await client.query(
    `SELECT promotion.id FROM promotions promotion
       JOIN agency_acceptances acceptance ON acceptance.promotion_id = promotion.id
        AND acceptance.workspace_id = promotion.workspace_id
      WHERE acceptance.id = $1 FOR UPDATE OF promotion`,
    [acceptanceId],
  );
  const result = await client.query<{
    workspaceId: string;
    promotionId: string;
    revisionId: string;
    revisionNo: number;
    promotionCode: string;
    acceptedRevisionId: string | null;
    acceptanceStatus: string;
    approvalStatus: string;
    operation: ExportPayload["operation"];
    reason: string | null;
    title: string;
    productName: string;
    promotionType: string;
    startDate: string;
    endDate: string;
    revisionSnapshot: unknown;
    questionnaireMode: string;
    questionnaireVersionId: string | null;
    questionnaireSchemaVersion: number | null;
    questionnaireContentHash: string | null;
    questionnaireSnapshot: unknown;
  }>(
    `SELECT acceptance.workspace_id AS "workspaceId", promotion.id AS "promotionId",
            revision.id AS "revisionId", revision.revision_no AS "revisionNo",
            promotion.promotion_code AS "promotionCode",
            promotion.accepted_revision_id AS "acceptedRevisionId",
            acceptance.status AS "acceptanceStatus", approval.status AS "approvalStatus",
            revision.revision_operation AS operation, revision.change_reason AS reason,
            revision.title, revision.product_name AS "productName",
            revision.promotion_type AS "promotionType", revision.start_date::text AS "startDate",
            revision.end_date::text AS "endDate", revision.snapshot AS "revisionSnapshot",
            revision.questionnaire_mode AS "questionnaireMode",
            revision.questionnaire_template_version_id AS "questionnaireVersionId",
            revision.questionnaire_schema_version AS "questionnaireSchemaVersion",
            revision.questionnaire_content_hash AS "questionnaireContentHash",
            revision.questionnaire_snapshot AS "questionnaireSnapshot"
       FROM agency_acceptances acceptance
       JOIN promotions promotion
         ON promotion.id = acceptance.promotion_id AND promotion.workspace_id = acceptance.workspace_id
       JOIN promotion_revisions revision
         ON revision.id = acceptance.revision_id
        AND revision.promotion_id = acceptance.promotion_id
        AND revision.workspace_id = acceptance.workspace_id
       JOIN approval_requests approval
         ON approval.revision_id = revision.id
        AND approval.promotion_id = revision.promotion_id
        AND approval.workspace_id = revision.workspace_id
       JOIN agency_workspace_assignments assignment
         ON assignment.workspace_id = acceptance.workspace_id
        AND assignment.coordinator_user_id = $2
        AND assignment.coordinator_role = 'agency_coordinator'
       JOIN agency_memberships membership
         ON membership.user_id = assignment.coordinator_user_id
        AND membership.role = 'agency_coordinator'
      WHERE acceptance.id = $1
      FOR UPDATE OF acceptance FOR SHARE OF assignment, membership`,
    [acceptanceId, userId],
  );
  const revision = result.rows[0];
  if (!revision) throw new ExportNotFoundError("Eligible agency acceptance not found");
  if (revision.acceptanceStatus !== "ACCEPTED"
      || revision.acceptedRevisionId !== revision.revisionId
      || revision.approvalStatus !== "APPROVED") {
    throw new ExportEligibilityError("Exportovat lze pouze přesnou revizi aktuálně přijatou agenturou.");
  }
  if (revision.questionnaireMode === "TEMPLATE") {
    const questionnaire = questionnaireDefinitionSchema.safeParse(revision.questionnaireSnapshot);
    if (!questionnaire.success || Object.keys(questionnaire.data.metadata ?? {}).length > 0) {
      throw new ExportValidationError("Dotazník obsahuje neplatnou definici nebo nepodporovaná metadata; kanonický v1 jej nemůže bezpečně předat.");
    }
  } else if (revision.questionnaireMode !== "NONE" || revision.questionnaireSnapshot !== null) {
    throw new ExportValidationError("Revize nemá platný zmrazený režim dotazníku.");
  }
  const stores = await client.query<{
    chainId: string;
    chainCode: string;
    storeId: string;
    storeCode: string;
    name: string;
    street: string | null;
    city: string | null;
    isActive: boolean;
    isServiceable: boolean;
  }>(
    `SELECT chain_id AS "chainId", chain_code AS "chainCode", store_id AS "storeId",
            store_code AS "storeCode", name, street, city,
            is_active AS "isActive", is_serviceable AS "isServiceable"
       FROM promotion_revision_stores
      WHERE promotion_revision_id = $1
      ORDER BY chain_code, store_code, store_id LIMIT 10001`,
    [revision.revisionId],
  );
  return {
    ...revision,
    revisionSnapshot: safeRevisionSnapshot(revision.revisionSnapshot),
    stores: stores.rows,
  };
}

export async function generateAgencyExport(
  db: Database,
  userId: string,
  input: z.infer<typeof generateExportInputSchema>,
): Promise<ExportBatchSummary> {
  const parsed = generateExportInputSchema.safeParse(input);
  if (!parsed.success) throw new ExportValidationError("Zkontrolujte revizi a verzi exportního profilu.");
  await requireCoordinatorAssignment(db, userId);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const profileResult = await client.query<{
      id: string;
      profileKey: string;
      profileName: string;
      version: number;
      definition: unknown;
      capabilities: { operations?: unknown };
      verified: boolean;
      available: boolean;
      generatable: boolean;
    }>(
      `SELECT version.id, profile.profile_key AS "profileKey",
              profile.display_name AS "profileName", version.version_no AS version,
              version.profile_definition AS definition, version.capabilities,
              version.verified, version.available, version.generatable
         FROM export_profile_versions version
         JOIN export_profiles profile ON profile.id = version.profile_id
        WHERE profile.profile_key = $1 AND version.version_no = $2
        FOR SHARE OF profile, version`,
      [parsed.data.profileKey, parsed.data.profileVersion],
    );
    const profile = profileResult.rows[0];
    if (!profile) throw new ExportNotFoundError("Export profile version not found");
    if (!profile.available || !profile.verified || !profile.generatable) {
      throw new ExportCapabilityError("Tento exportní profil je neověřený a nelze jej generovat.");
    }
    if (profile.profileKey !== "PROMOPILOT_CANONICAL" || profile.version !== 1) {
      throw new ExportCapabilityError("Generátor podporuje pouze kanonický profil PromoPilot v1.");
    }
    const definition = profileDefinitionSchema.safeParse(profile.definition);
    if (!definition.success) throw new ExportCapabilityError("Definice exportního profilu není podporována.");

    const payload = await loadExportPayload(client, parsed.data.acceptanceId, userId);
    const allowedOperations = Array.isArray(profile.capabilities.operations)
      ? profile.capabilities.operations
      : [];
    if (!allowedOperations.includes(payload.operation)) {
      throw new ExportCapabilityError("Exportní profil tuto operaci nepodporuje.");
    }
    const bytes = await createWorkbook(definition.data, payload);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filename = safeFilename(payload.promotionCode, payload.revisionNo);
    const batchResult = await client.query<{
      id: string;
      createdAt: Date;
    }>(
      `INSERT INTO export_batches
         (workspace_id, promotion_id, revision_id, profile_version_id, operation,
          requesting_actor_id, artifact_filename, artifact_mime_type, artifact_bytes, artifact_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, created_at AS "createdAt"`,
      [payload.workspaceId, payload.promotionId, payload.revisionId, profile.id,
        payload.operation, userId, filename, exportArtifactMimeType, bytes, sha256],
    );
    const batch = batchResult.rows[0];
    if (!batch) throw new Error("Export batch insert did not return an identifier");
    await client.query(
      `INSERT INTO export_batch_items (batch_id, workspace_id, promotion_id, revision_id, operation)
       VALUES ($1, $2, $3, $4, $5)`,
      [batch.id, payload.workspaceId, payload.promotionId, payload.revisionId, payload.operation],
    );
    await client.query(
      `INSERT INTO export_batch_item_stores (batch_id, revision_id, store_id)
       SELECT $1, promotion_revision_id, store_id
         FROM promotion_revision_stores WHERE promotion_revision_id = $2`,
      [batch.id, payload.revisionId],
    );
    await client.query("UPDATE export_batches SET sealed = true WHERE id = $1", [batch.id]);
    await client.query("COMMIT");
    return {
      id: batch.id,
      workspaceId: payload.workspaceId,
      promotionId: payload.promotionId,
      revisionId: payload.revisionId,
      promotionCode: payload.promotionCode,
      revisionNo: payload.revisionNo,
      profileKey: parsed.data.profileKey,
      profileName: profile.profileName,
      profileVersion: profile.version,
      operation: payload.operation,
      status: "GENERATED",
      requestedBy: userId,
      createdAt: batch.createdAt,
      downloadedAt: null,
      confirmedAt: null,
      confirmationNote: null,
      confirmationReference: null,
      filename,
      mimeType: exportArtifactMimeType,
      sha256,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function getAgencyExportBatch(
  db: Queryable,
  userId: string,
  batchId: string,
): Promise<ExportBatchSummary> {
  await requireCoordinatorAssignment(db, userId);
  const result = await db.query<ExportBatchSummary>(
    `SELECT batch.id, batch.workspace_id AS "workspaceId", batch.promotion_id AS "promotionId",
            batch.revision_id AS "revisionId", promotion.promotion_code AS "promotionCode",
            revision.revision_no AS "revisionNo", profile.profile_key AS "profileKey",
            profile.display_name AS "profileName", profile_version.version_no AS "profileVersion",
            batch.operation, batch.status, batch.requesting_actor_id AS "requestedBy",
            batch.created_at AS "createdAt", batch.downloaded_at AS "downloadedAt",
            batch.confirmed_at AS "confirmedAt", batch.confirmation_note AS "confirmationNote",
            batch.confirmation_reference AS "confirmationReference",
            batch.artifact_filename AS filename, batch.artifact_mime_type AS "mimeType",
            batch.artifact_sha256 AS sha256
       FROM export_batches batch
       JOIN agency_workspace_assignments assignment
         ON assignment.workspace_id = batch.workspace_id
        AND assignment.coordinator_user_id = $2
        AND assignment.coordinator_role = 'agency_coordinator'
       JOIN agency_memberships membership
         ON membership.user_id = assignment.coordinator_user_id
        AND membership.role = 'agency_coordinator'
       JOIN promotions promotion ON promotion.id = batch.promotion_id AND promotion.workspace_id = batch.workspace_id
       JOIN promotion_revisions revision
         ON revision.id = batch.revision_id AND revision.promotion_id = batch.promotion_id
        AND revision.workspace_id = batch.workspace_id
       JOIN export_profile_versions profile_version ON profile_version.id = batch.profile_version_id
       JOIN export_profiles profile ON profile.id = profile_version.profile_id
      WHERE batch.id = $1`,
    [batchId, userId],
  );
  const batch = result.rows[0];
  if (!batch) throw new ExportNotFoundError("Export batch not found");
  return batch;
}

export async function downloadAgencyExport(
  db: Database,
  userId: string,
  batchId: string,
): Promise<{ bytes: Buffer; filename: string; mimeType: string; sha256: string }> {
  await requireCoordinatorAssignment(db, userId);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{
      status: ExportBatchStatus;
      bytes: Buffer;
      filename: string;
      mimeType: string;
      sha256: string;
    }>(
      `SELECT batch.status, batch.artifact_bytes AS bytes, batch.artifact_filename AS filename,
              batch.artifact_mime_type AS "mimeType", batch.artifact_sha256 AS sha256
         FROM export_batches batch
         JOIN agency_workspace_assignments assignment
           ON assignment.workspace_id = batch.workspace_id
          AND assignment.coordinator_user_id = $2
          AND assignment.coordinator_role = 'agency_coordinator'
         JOIN agency_memberships membership
           ON membership.user_id = assignment.coordinator_user_id
          AND membership.role = 'agency_coordinator'
        WHERE batch.id = $1
        FOR UPDATE OF batch FOR SHARE OF assignment, membership`,
      [batchId, userId],
    );
    const artifact = result.rows[0];
    if (!artifact) throw new ExportNotFoundError("Export batch not found");
    if (artifact.status === "FAILED") throw new ExportConflictError(artifact.status);
    if (artifact.status === "GENERATED") {
      await client.query(
        `UPDATE export_batches SET status = 'DOWNLOADED', downloaded_at = now()
          WHERE id = $1 AND status = 'GENERATED'`,
        [batchId],
      );
    }
    await client.query("COMMIT");
    return { bytes: artifact.bytes, filename: artifact.filename, mimeType: artifact.mimeType, sha256: artifact.sha256 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function confirmAgencyExportUpload(
  db: Database,
  userId: string,
  batchId: string,
  input: z.infer<typeof confirmExportInputSchema>,
): Promise<{ status: "UPLOAD_CONFIRMED"; confirmedAt: Date }> {
  const parsed = confirmExportInputSchema.safeParse(input);
  if (!parsed.success) throw new ExportValidationError("Zkontrolujte očekávaný stav, poznámku a referenci.");
  await requireCoordinatorAssignment(db, userId);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query<{ status: ExportBatchStatus }>(
      `SELECT batch.status
         FROM export_batches batch
         JOIN agency_workspace_assignments assignment
           ON assignment.workspace_id = batch.workspace_id
          AND assignment.coordinator_user_id = $2
          AND assignment.coordinator_role = 'agency_coordinator'
         JOIN agency_memberships membership
           ON membership.user_id = assignment.coordinator_user_id
          AND membership.role = 'agency_coordinator'
        WHERE batch.id = $1
        FOR UPDATE OF batch FOR SHARE OF assignment, membership`,
      [batchId, userId],
    );
    const batch = current.rows[0];
    if (!batch) throw new ExportNotFoundError("Export batch not found");
    if (batch.status !== parsed.data.expectedStatus) throw new ExportConflictError(batch.status);
    const updated = await client.query<{ confirmedAt: Date }>(
      `UPDATE export_batches
          SET status = 'UPLOAD_CONFIRMED', confirmed_at = now(), confirmed_by = $2,
              confirmed_by_role = 'agency_coordinator', confirmation_note = $3,
              confirmation_reference = $4
        WHERE id = $1 AND status = 'DOWNLOADED'
        RETURNING confirmed_at AS "confirmedAt"`,
      [batchId, userId, parsed.data.note || null, parsed.data.reference || null],
    );
    const confirmation = updated.rows[0];
    if (!confirmation) throw new ExportConflictError(batch.status);
    await client.query("COMMIT");
    return { status: "UPLOAD_CONFIRMED", confirmedAt: confirmation.confirmedAt };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}