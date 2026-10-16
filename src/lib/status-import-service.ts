import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database, Queryable, TransactionClient } from "@/lib/db-types";
import { getAgencyRole } from "@/lib/agency-service";
import { ImportInputError, parseImportFile, type ImportFileOptions, type ImportTable } from "@/lib/status-import-parser";
import { commitImportSchema, importFields, importMappingSchema, safeImportEvidenceUrl, type CommitImportInput, type ImportBatchView, type ImportMapping, type ImportRowFeedback, type NormalizedObservation } from "@/lib/status-import-contract";

export class ImportForbiddenError extends Error {}
export class ImportNotFoundError extends Error {}
export class ImportConflictError extends Error {}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const uuid = z.uuid();
const dateInPrague = (date: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

export async function requireImportAssignment(db: Queryable, userId: string, workspaceId: string, lock = false): Promise<void> {
  if (!uuid.safeParse(workspaceId).success) throw new ImportInputError("Neplatný pracovní prostor.");
  const result = await db.query(
    `SELECT assignment.id FROM agency_workspace_assignments assignment
     JOIN agency_memberships membership ON membership.user_id = assignment.coordinator_user_id AND membership.role = 'agency_coordinator'
     WHERE assignment.workspace_id = $1 AND assignment.coordinator_user_id = $2
       AND assignment.coordinator_role = 'agency_coordinator' ${lock ? "FOR SHARE OF assignment, membership" : ""}`,
    [workspaceId, userId],
  );
  if (!result.rows.length) throw new ImportForbiddenError("Import vyžaduje výslovně přiřazeného koordinátora.");
}

export async function listImportWorkspaces(db: Queryable, userId: string): Promise<{ id: string; name: string }[]> {
  if (await getAgencyRole(db, userId) !== "agency_coordinator") throw new ImportForbiddenError("Import vyžaduje agenturního koordinátora.");
  const result = await db.query<{ id: string; name: string }>(
    `SELECT workspace.id, workspace.name FROM client_workspaces workspace
     JOIN agency_workspace_assignments assignment ON assignment.workspace_id = workspace.id AND assignment.coordinator_user_id = $1
     JOIN agency_memberships membership ON membership.user_id = assignment.coordinator_user_id AND membership.role = 'agency_coordinator'
     WHERE assignment.coordinator_role = 'agency_coordinator' ORDER BY workspace.name, workspace.id LIMIT 100`, [userId],
  );
  return result.rows;
}

async function transaction<Result>(db: Database, action: (client: TransactionClient) => Promise<Result>): Promise<Result> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function inspectStatusImport(db: Queryable, userId: string, workspaceId: string, bytes: Buffer, options: ImportFileOptions): Promise<ImportTable> {
  await requireImportAssignment(db, userId, workspaceId);
  return parseImportFile(bytes, options);
}

export function normalizeImportTime(text: string, now = new Date()) {
  if (/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(text)) {
    const parsed = new Date(`${text}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) throw new ImportInputError("Neplatné ISO datum.");
    if (text > dateInPrague(now)) throw new ImportInputError("Datum kontroly je v budoucnosti.");
    return { observedAt: null, observedDate: text, precision: "DATE" as const, originalTimezone: null };
  }
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)
      || !z.iso.datetime({ offset: true }).safeParse(text).success) throw new ImportInputError("Čas musí být ISO s offsetem/Z (nejvýše milisekundy) nebo datum YYYY-MM-DD; lokální časy a excelová čísla nejsou podporovány.");
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > now.getTime()) throw new ImportInputError("Čas kontroly je neplatný nebo v budoucnosti.");
  return { observedAt: parsed.toISOString(), observedDate: dateInPrague(parsed), precision: "TIMESTAMP" as const, originalTimezone: text.match(/(Z|[+-]\d{2}:\d{2})$/)![1] };
}

async function resolveRow(db: Queryable, workspaceId: string, original: ImportRowFeedback["original"], mapping: ImportMapping, now: Date): Promise<{ normalized: NormalizedObservation; warnings: string[] }> {
  const value = (field: typeof importFields[number]) => original[field] ?? "";
  for (const field of ["promotion_id", "store_id"] as const) {
    if (value(field) && !uuid.safeParse(value(field)).success) throw new ImportInputError(`Neplatné UUID: ${field}.`);
  }
  if (!value("promotion_id") && !value("promotion_code")) throw new ImportInputError("Chybí identifikátor promoce.");
  if (!value("store_id") && !(value("store_code") && value("chain_code"))) throw new ImportInputError("Chybí prodejna nebo řetězec.");
  const sourceStatus = value("status");
  const status = mapping.statuses[sourceStatus];
  if (!Object.hasOwn(mapping.statuses, sourceStatus) || !status) throw new ImportInputError(`Neznámý status: ${sourceStatus.slice(0, 100)}.`);
  if (sourceStatus.length > 100 || value("source_record_id").length > 160 || value("reason_code").length > 160) throw new ImportInputError("Status nebo zdrojový identifikátor překračuje limit.");
  const time = normalizeImportTime(value("observed_at"), now);
  const promotion = (await db.query<{ id: string; acceptedId: string | null; code: string }>(
    `SELECT id, accepted_revision_id AS "acceptedId", promotion_code AS code FROM promotions
     WHERE workspace_id = $1 AND ($2 = '' OR id::text = $2) AND ($3 = '' OR promotion_code = $3) FOR SHARE`,
    [workspaceId, value("promotion_id"), value("promotion_code")],
  )).rows[0];
  if (!promotion?.acceptedId) throw new ImportInputError("Promoce neexistuje v pracovním prostoru nebo nemá přijatou revizi.");
  const suppliedRevision = value("promotion_revision");
  if (suppliedRevision && !uuid.safeParse(suppliedRevision).success && !/^[1-9]\d{0,8}$/.test(suppliedRevision)) throw new ImportInputError("Revize promoce musí být UUID nebo kladné číslo.");
  const revision = (await db.query<{ id: string; startDate: string; endDate: string; questionnaireId: string | null }>(
    `SELECT revision.id, revision.start_date::text AS "startDate", revision.end_date::text AS "endDate",
            revision.questionnaire_template_version_id AS "questionnaireId"
       FROM promotion_revisions revision
       JOIN agency_acceptances acceptance ON acceptance.revision_id = revision.id AND acceptance.workspace_id = revision.workspace_id AND acceptance.promotion_id = revision.promotion_id
       JOIN approval_requests approval ON approval.revision_id = revision.id AND approval.workspace_id = revision.workspace_id AND approval.promotion_id = revision.promotion_id
      WHERE revision.workspace_id = $1 AND revision.promotion_id = $2 AND acceptance.status = 'ACCEPTED' AND approval.status = 'APPROVED'
        AND (($3 = '' AND revision.id = $4) OR ($3 <> '' AND (revision.id::text = $3 OR revision.revision_no::text = $3)))
        AND revision.revision_operation <> 'CANCEL' AND revision.store_snapshot_sealed FOR SHARE OF acceptance`,
    [workspaceId, promotion.id, suppliedRevision, promotion.acceptedId],
  )).rows[0];
  if (!revision) throw new ImportInputError("Revize nepatří do přijaté historie této promoce nebo jde o zrušení.");
  const questionnaire = value("questionnaire_revision");
  if (questionnaire) {
    if (!revision.questionnaireId) throw new ImportInputError("Revize nemá dotazník.");
    const matches = await db.query(
      `SELECT 1 FROM questionnaire_template_versions WHERE id = $1 AND (id::text = $2 OR version_no::text = $2)`, [revision.questionnaireId, questionnaire],
    );
    if (!matches.rows.length) throw new ImportInputError("Revize dotazníku neodpovídá zmrazenému zadání.");
  }
  const store = (await db.query<{ id: string; code: string }>(
    `SELECT store_id AS id, store_code AS code FROM promotion_revision_stores
     WHERE workspace_id = $1 AND promotion_id = $2 AND promotion_revision_id = $3
       AND ($4 = '' OR store_id::text = $4) AND ($5 = '' OR store_code = $5) AND ($6 = '' OR chain_code = $6)`,
    [workspaceId, promotion.id, revision.id, value("store_id"), value("store_code"), value("chain_code")],
  )).rows;
  if (store.length !== 1) throw new ImportInputError("Prodejna není jednoznačně součástí přesného snapshotu revize.");
  const evidenceUrl = safeImportEvidenceUrl(value("evidence_url"));
  if (value("evidence_url") && !evidenceUrl) throw new ImportInputError("Důkaz musí být HTTP(S) odkaz bez přihlašovacích údajů, query a fragmentu.");
  // Hash v1 uses ordered, trimmed ORIGINAL fields, canonical time/status and source; never batch/arrival or an inferred revision.
  const contentHash = hash(JSON.stringify([mapping.sourceSystem, ...importFields.map((field) => [field, field === "observed_at" ? time.observedAt ?? time.observedDate : value(field)]), status]));
  return {
    normalized: {
      promotionId: promotion.id, revisionId: revision.id, scopeAcceptedRevisionId: promotion.acceptedId,
      storeId: store[0].id, promotionCode: promotion.code, storeCode: store[0].code, revisionKnown: !!suppliedRevision,
      sourceRecordId: value("source_record_id") || null, sourceStatus, status, ...time, originalTime: value("observed_at"),
      reasonCode: value("reason_code") || null, reasonText: value("reason_text") || null, evidenceUrl,
      contentHash, dedupKey: value("source_record_id") ? `id:${value("source_record_id")}` : `hash:${contentHash}`,
    },
    warnings: time.observedDate < revision.startDate || time.observedDate > revision.endDate ? ["Kontrola je mimo termín promoce; potvrzení vyžaduje zdůvodnění."] : [],
  };
}

function contradictory(left: NormalizedObservation, right: NormalizedObservation): boolean {
  return left.promotionId === right.promotionId && left.storeId === right.storeId && left.revisionId === right.revisionId
    && left.status !== right.status && left.observedDate === right.observedDate
    && (left.precision === "DATE" || right.precision === "DATE" || left.observedAt === right.observedAt);
}

async function duplicateAndConflict(db: Queryable, workspaceId: string, source: string, row: NormalizedObservation): Promise<boolean> {
  const existing = (await db.query<{ contentHash: string }>(
    `SELECT content_hash AS "contentHash" FROM status_observations WHERE workspace_id = $1 AND source_system = $2 AND dedup_key = $3`, [workspaceId, source, row.dedupKey],
  )).rows[0];
  if (existing && existing.contentHash !== row.contentHash) throw new ImportInputError("Zdrojové ID má jiný obsah: vyžaduje opravu; režim oprav není podporován.");
  const conflict = await db.query(
    `SELECT 1 FROM status_observations WHERE workspace_id = $1 AND promotion_id = $2 AND revision_id = $3 AND store_id = $4
      AND observed_date = $5::date AND status <> $6
      AND (time_precision = 'DATE' OR $7 = 'DATE' OR observed_at = $8::timestamptz) LIMIT 1`,
    [workspaceId, row.promotionId, row.revisionId, row.storeId, row.observedDate, row.status, row.precision, row.observedAt],
  );
  if (conflict.rows.length) throw new ImportInputError("Stejný čas nebo neurčité datum má rozporné statusy; nelze určit vítěze.");
  return !!existing;
}

export async function previewStatusImport(db: Database, userId: string, workspaceId: string, bytes: Buffer, options: ImportFileOptions, input: unknown): Promise<ImportBatchView> {
  await requireImportAssignment(db, userId, workspaceId);
  const parsedMapping = importMappingSchema.safeParse(input);
  if (!parsedMapping.success) throw new ImportInputError("Neplatné mapování, zdroj nebo režim. Podporován je pouze ATOMIC a ISO_DATE_OR_OFFSET.");
  const mapping = parsedMapping.data;
  const parsed = await parseImportFile(bytes, options);
  if (!parsed.rows.length) throw new ImportInputError("Vyberte konkrétní list a mapování.");
  if (Object.values(mapping.columns).some((header) => !parsed.headers.includes(header!))) throw new ImportInputError("Mapování odkazuje na neexistující hlavičku.");
  const now = new Date();
  const id = await transaction(db, async (client) => {
    await requireImportAssignment(client, userId, workspaceId, true);
    await client.query("SELECT id FROM client_workspaces WHERE id = $1 FOR UPDATE", [workspaceId]);
    const batch = (await client.query<{ id: string }>(
      `INSERT INTO status_import_batches (workspace_id, created_by, source_system, mapping_snapshot, mapping_version, file_sha256, received_at, parsing_snapshot)
       VALUES ($1,$2,$3,$4::jsonb,1,$5,$6,$7::jsonb) RETURNING id`, [workspaceId, userId, mapping.sourceSystem, JSON.stringify(mapping), hash(bytes), now, JSON.stringify(parsed.selection)],
    )).rows[0];
    const seen = new Map<string, NormalizedObservation>();
    const normalizedRows: NormalizedObservation[] = [];
    for (let index = 0; index < parsed.rows.length; index++) {
      const original: ImportRowFeedback["original"] = {};
      for (const field of importFields) {
        const header = mapping.columns[field];
        if (header) original[field] = parsed.rows[index][parsed.headers.indexOf(header)].trim();
      }
      const feedback: ImportRowFeedback = { row: index + 2, original, normalized: null, errors: [], warnings: [], duplicate: false };
      try {
        const result = await resolveRow(client, workspaceId, original, mapping, now);
        feedback.normalized = result.normalized;
        feedback.warnings = result.warnings;
        const row = result.normalized;
        const previous = seen.get(row.dedupKey);
        if (previous && previous.contentHash !== row.contentHash) throw new ImportInputError("Stejné zdrojové ID má v souboru jiný obsah; opravy nejsou podporovány.");
        if (normalizedRows.some((other) => contradictory(other, row))) throw new ImportInputError("Rozporné statusy ve stejném čase nebo dni v souboru.");
        feedback.duplicate = await duplicateAndConflict(client, workspaceId, mapping.sourceSystem, row) || !!previous;
        seen.set(row.dedupKey, row);
        normalizedRows.push(row);
      } catch (error) {
        if (!(error instanceof ImportInputError)) throw error;
        feedback.errors.push(error.message);
      }
      await client.query("INSERT INTO status_import_rows (batch_id, workspace_id, row_no, feedback) VALUES ($1,$2,$3,$4::jsonb)", [batch.id, workspaceId, feedback.row, JSON.stringify(feedback)]);
    }
    await client.query("UPDATE status_import_batches SET sealed = true WHERE id = $1", [batch.id]);
    return batch.id;
  });
  return getStatusImport(db, userId, id);
}

interface BatchRecord {
  id: string; workspaceId: string; status: "PREVIEW" | "COMMITTED"; version: number; mapping: ImportMapping;
  fileSelection: ImportBatchView["fileSelection"];
  receivedAt: Date; committedAt: Date | null; acknowledgement: string | null; insertedCount: number; duplicateCount: number; commitKey: string | null;
}
const batchColumns = `id, workspace_id AS "workspaceId", status, version, mapping_snapshot AS mapping, received_at AS "receivedAt",
  committed_at AS "committedAt", acknowledgement, inserted_count AS "insertedCount", duplicate_count AS "duplicateCount", commit_key AS "commitKey", parsing_snapshot AS "fileSelection"`;

async function authorizedBatch(db: Queryable, userId: string, id: string): Promise<BatchRecord> {
  if (!uuid.safeParse(id).success) throw new ImportNotFoundError();
  const batch = (await db.query<BatchRecord>(`SELECT ${batchColumns} FROM status_import_batches WHERE id = $1`, [id])).rows[0];
  if (!batch) throw new ImportNotFoundError();
  await requireImportAssignment(db, userId, batch.workspaceId);
  return batch;
}

export async function getStatusImport(db: Queryable, userId: string, id: string, page = 1): Promise<ImportBatchView> {
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new ImportInputError("Neplatná stránka.");
  const batch = await authorizedBatch(db, userId, id);
  const all = (await db.query<{ feedback: ImportRowFeedback }>("SELECT feedback FROM status_import_rows WHERE batch_id = $1 ORDER BY row_no LIMIT 1000", [id])).rows.map((row) => row.feedback);
  const counts = {
    total: all.length, errors: all.filter((row) => row.errors.length).length, warnings: all.filter((row) => row.warnings.length).length,
    duplicates: all.filter((row) => row.duplicate && !row.errors.length).length, ready: all.filter((row) => !row.errors.length && !row.duplicate).length,
  };
  return { id: batch.id, workspaceId: batch.workspaceId, status: batch.status, version: batch.version, mapping: batch.mapping,
    fileSelection: batch.fileSelection, acknowledgement: batch.acknowledgement, insertedCount: batch.insertedCount, duplicateCount: batch.duplicateCount,
    receivedAt: batch.receivedAt.toISOString(), committedAt: batch.committedAt?.toISOString() ?? null,
    counts, rows: all.slice((page - 1) * 50, page * 50), page, hasMore: all.length > page * 50 };
}

export async function commitStatusImport(db: Database, userId: string, id: string, input: CommitImportInput): Promise<ImportBatchView> {
  const parsed = commitImportSchema.safeParse(input);
  if (!parsed.success) throw new ImportInputError("Neplatné potvrzení; opravy a částečné importy nejsou podporovány.");
  const command = parsed.data;
  const initial = await authorizedBatch(db, userId, id);
  await transaction(db, async (client) => {
    await requireImportAssignment(client, userId, initial.workspaceId, true);
    await client.query("SELECT id FROM client_workspaces WHERE id = $1 FOR UPDATE", [initial.workspaceId]);
    const batch = (await client.query<BatchRecord>(`SELECT ${batchColumns} FROM status_import_batches WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (batch.status === "COMMITTED") {
      if (batch.commitKey === command.idempotencyKey && batch.version === command.expectedVersion + 1
          && batch.acknowledgement === (command.acknowledgement ?? null)) return;
      throw new ImportConflictError("Dávka již byla potvrzena jiným požadavkem.");
    }
    if (batch.version !== command.expectedVersion) throw new ImportConflictError("Náhled je zastaralý.");
    const keyUsed = await client.query("SELECT 1 FROM status_import_batches WHERE workspace_id = $1 AND commit_key = $2", [batch.workspaceId, command.idempotencyKey]);
    if (keyUsed.rows.length) throw new ImportConflictError("Klíč potvrzení už patří jiné dávce.");
    const rows = (await client.query<{ feedback: ImportRowFeedback }>("SELECT feedback FROM status_import_rows WHERE batch_id = $1 ORDER BY row_no LIMIT 1000", [id])).rows.map((row) => row.feedback);
    if (!rows.length || rows.some((row) => row.errors.length || !row.normalized)) throw new ImportInputError("Dávka obsahuje chyby; nebyl importován žádný řádek.");
    if (rows.some((row) => row.warnings.length) && !command.acknowledgement) throw new ImportInputError("Kontroly mimo termín vyžadují výslovné zdůvodnění.");
    let inserted = 0;
    let duplicates = 0;
    const checked: NormalizedObservation[] = [];
    for (const feedback of rows) {
      const current = (await resolveRow(client, batch.workspaceId, feedback.original, batch.mapping, new Date())).normalized;
      const frozen = feedback.normalized!;
      if (current.revisionId !== frozen.revisionId || current.scopeAcceptedRevisionId !== frozen.scopeAcceptedRevisionId
          || current.storeId !== frozen.storeId || current.contentHash !== frozen.contentHash) throw new ImportConflictError("Přijatý rozsah se od náhledu změnil; vytvořte nový náhled.");
      if (checked.some((row) => contradictory(row, current))) throw new ImportInputError("Konflikt statusů v dávce.");
      checked.push(current);
      if (await duplicateAndConflict(client, batch.workspaceId, batch.mapping.sourceSystem, frozen)) { duplicates++; continue; }
      await client.query(
        `INSERT INTO status_observations (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,
          content_hash,dedup_key,source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,
          reason_code,reason_text,evidence_url,received_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
        [batch.workspaceId, frozen.promotionId, frozen.revisionId, frozen.storeId, id, feedback.row, batch.mapping.sourceSystem, frozen.sourceRecordId,
          frozen.contentHash, frozen.dedupKey, frozen.sourceStatus, frozen.status, frozen.observedAt, frozen.observedDate, frozen.precision,
          frozen.originalTime, frozen.originalTimezone, frozen.revisionKnown, frozen.reasonCode, frozen.reasonText, frozen.evidenceUrl, batch.receivedAt],
      );
      inserted++;
    }
    await client.query(
      `UPDATE status_import_batches SET status = 'COMMITTED', version = version + 1, committed_at = now(), committed_by = $2,
       commit_key = $3, acknowledgement = $4, inserted_count = $5, duplicate_count = $6 WHERE id = $1`,
      [id, userId, command.idempotencyKey, command.acknowledgement ?? null, inserted, duplicates],
    );
  });
  return getStatusImport(db, userId, id);
}

export async function listStatusImports(db: Queryable, userId: string, workspaceId: string, page = 1) {
  await requireImportAssignment(db, userId, workspaceId);
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new ImportInputError("Neplatná stránka.");
  const rows = (await db.query<{ id: string; status: string; receivedAt: Date; sourceSystem: string; insertedCount: number; duplicateCount: number }>(
    `SELECT id,status,received_at AS "receivedAt",source_system AS "sourceSystem",inserted_count AS "insertedCount",duplicate_count AS "duplicateCount"
     FROM status_import_batches WHERE workspace_id = $1 ORDER BY received_at DESC,id LIMIT 21 OFFSET $2`, [workspaceId, (page - 1) * 20],
  )).rows;
  return { batches: rows.slice(0, 20), page, hasMore: rows.length > 20 };
}

export async function listStatusObservations(db: Queryable, userId: string, workspaceId: string, page = 1, history = false) {
  await requireImportAssignment(db, userId, workspaceId);
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new ImportInputError("Neplatná stránka.");
  const rows = (await db.query<{
    id: string; promotionCode: string; storeCode: string; revisionNo: number; revisionKnown: boolean; currentScope: boolean;
    status: string; sourceSystem: string; observedAt: Date | null; observedDate: string; precision: string; importedAt: Date;
    reasonCode: string | null; reasonText: string | null; evidenceUrl: string | null;
  }>(
    `WITH ranked AS (
      SELECT observation.*, row_number() OVER (PARTITION BY observation.promotion_id,observation.revision_id,observation.store_id
        ORDER BY observed_date DESC,observed_at DESC NULLS LAST,observation.id) AS position
      FROM status_observations observation WHERE observation.workspace_id = $1
    ) SELECT ranked.id,promotion.promotion_code AS "promotionCode",store.store_code AS "storeCode",revision.revision_no AS "revisionNo",
       ranked.revision_known AS "revisionKnown",(promotion.accepted_revision_id = ranked.revision_id) AS "currentScope",ranked.status,
       ranked.source_system AS "sourceSystem",ranked.observed_at AS "observedAt",ranked.observed_date::text AS "observedDate",
      ranked.time_precision AS precision,ranked.imported_at AS "importedAt",ranked.reason_text AS "reasonText",
      ranked.reason_code AS "reasonCode",ranked.evidence_url AS "evidenceUrl"
      FROM ranked JOIN promotions promotion ON promotion.id = ranked.promotion_id AND promotion.workspace_id = ranked.workspace_id
      JOIN promotion_revisions revision ON revision.id = ranked.revision_id AND revision.workspace_id = ranked.workspace_id
      JOIN promotion_revision_stores store ON store.promotion_revision_id = ranked.revision_id AND store.store_id = ranked.store_id AND store.workspace_id = ranked.workspace_id
      WHERE ($2::boolean OR ranked.position = 1) ORDER BY ranked.observed_date DESC,ranked.observed_at DESC NULLS LAST,ranked.id LIMIT 51 OFFSET $3`,
    [workspaceId, history, (page - 1) * 50],
  )).rows;
  return { observations: rows.slice(0, 50).map((row) => ({ ...row, evidenceUrl: safeImportEvidenceUrl(row.evidenceUrl) })), page, hasMore: rows.length > 50 };
}