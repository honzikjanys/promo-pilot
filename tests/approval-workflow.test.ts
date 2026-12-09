import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import { commitStatusImport, getStatusImport, ImportConflictError, ImportForbiddenError, inspectStatusImport, listImportProfiles, saveImportProfile, listImportWorkspaces, listStatusObservations, previewStatusImport } from "@/lib/status-import-service";
import type { ImportMapping } from "@/lib/status-import-contract";
import { createChain, createStore, storeInputSchema, WorkspaceForbiddenError } from "@/lib/reference-data-service";
import { createStorePanel, StorePanelForbiddenError } from "@/lib/store-panel-service";
import {
  appendPromotionDraftRevision,
  createPromotionCancellation,
  createPromotion,
  getPromotion,
  promotionInputSchema,
  promotionCancellationInputSchema,
  promotionRevisionInputSchema,
  PromotionValidationError,
  WorkspaceAccessError,
} from "@/lib/promotion-service";
import {
  ExportCapabilityError,
  ExportConflictError,
  ExportEligibilityError,
  ExportForbiddenError,
  ExportNotFoundError,
  ExportValidationError,
  confirmAgencyExportUpload,
  downloadAgencyExport,
  generateAgencyExport,
  getAgencyExportBatch,
  listAgencyExportData,
} from "@/lib/promotion-export-service";
import {
  createQuestionnaire,
  publishQuestionnaireVersion,
  questionnaireDefinitionSchema,
} from "@/lib/questionnaire-service";
import {
  AgencyConflictError,
  AgencyForbiddenError,
  AgencyNotFoundError,
  AgencyValidationError,
  assignAgencyCoordinator,
  decideAgencyAcceptance,
  listAgencyAssignments,
  listAssignedAgencyAcceptances,
} from "@/lib/agency-service";
import {
  ApprovalConflictError,
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  ApprovalValidationError,
  decideApprovalRequest,
  getApprovalPolicyContext,
  getPromotionApprovalOverview,
  setApprovalPolicy,
  submitPromotionForApproval,
} from "@/lib/approval-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));

const statusMapping: ImportMapping = {
  version: 1, sourceSystem: "synthetic", mode: "ATOMIC", timeContract: "ISO_DATE_OR_OFFSET",
  columns: { promotion_code: "promotion_code", chain_code: "chain_code", store_code: "store_code", observed_at: "observed_at", status: "status", source_record_id: "source_record_id" },
  statuses: { OK: "OK", ISSUE: "ISSUE", UNKNOWN: "UNKNOWN", NOT_APPLICABLE: "NOT_APPLICABLE" },
};
const statusCsv = (rows: string[]) => Buffer.from("promotion_code;chain_code;store_code;observed_at;status;source_record_id\n" + rows.join("\n"));
const statusPreview = (rows: string[], mapping = statusMapping) => previewStatusImport(db, agencyCoordinator, workspace, statusCsv(rows), { format: "CSV", delimiter: ";" }, mapping);
const statusCommit = (id: string, acknowledgement?: string) => commitStatusImport(db, agencyCoordinator, id, { expectedVersion: 1, idempotencyKey: randomUUID(), mode: "ATOMIC", ...(acknowledgement ? { acknowledgement } : {}) });

async function prepareStatusPromotion(code = "IMPORT-001") {
  const promotion = await createTestPromotion({ code, startDate: "2026-01-01", endDate: "2026-01-31" });
  await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
  const approved = await approvePromotion(promotion.id);
  await assignAgencyCoordinator(db, agencyAdmin, { workspaceSlug: "approval-client-a", email: "agency-coordinator@example.test" });
  await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, { expectedVersion: 1, status: "RECEIVED" });
  await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, { expectedVersion: 2, status: "ACCEPTED" });
  return { ...promotion, ...approved };
}

describe("atomic append-only status import", () => {
  it("persists Excel time settings in profile and batch and commits the frozen interpretation", async () => {
    await prepareStatusPromotion();
    const mapping = { ...statusMapping, xlsxTime: { precision: "TIMESTAMP" as const, offset: "+02:00" } };
    const profile = await saveImportProfile(db, agencyCoordinator, workspace, { name: "Excel", mapping, fileSelection: { format: "XLSX", worksheet: "Statusy" } });
    expect((await listImportProfiles(db, agencyCoordinator, workspace)).profiles[0].mapping.xlsxTime).toEqual(mapping.xlsxTime);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Statusy");
    sheet.addRows([["promotion_code", "chain_code", "store_code", "observed_at", "status", "source_record_id"], ["IMPORT-001", "BIL", "00123", new Date("2026-01-12T10:30:00Z"), "OK", "excel-time"]]);
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    const options = { format: "XLSX" as const, worksheet: "Statusy" };
    const inspected = await inspectStatusImport(db, agencyCoordinator, workspace, bytes, options);
    expect(inspected.headers).toContain("observed_at");
    const preview = await previewStatusImport(db, agencyCoordinator, workspace, bytes, options, profile.mapping);
    expect(preview.fileSelection.xlsxTime).toEqual(mapping.xlsxTime);
    expect(preview.rows[0].normalized).toMatchObject({ precision: "TIMESTAMP", observedAt: "2026-01-12T08:30:00.000Z", originalTimezone: "+02:00", storeCode: "00123", originalTime: expect.stringMatching(/^XLSX serial .* \(1900\)$/) });
    expect((await getStatusImport(db, agencyCoordinator, preview.id)).fileSelection.xlsxTime).toEqual(mapping.xlsxTime);
    expect(await statusCommit(preview.id)).toMatchObject({ insertedCount: 1 });
    await expect(previewStatusImport(db, agencyCoordinator, workspace, bytes, options, { ...mapping, xlsxTime: { precision: "TIMESTAMP" } })).rejects.toThrow("Neplatné mapování");
    sheet.getCell("C2").value = 123;
    await expect(previewStatusImport(db, agencyCoordinator, workspace, Buffer.from(await workbook.xlsx.writeBuffer()), options, mapping)).rejects.toThrow("úvodní nuly");
  });
  it("scopes profiles, prevents stale and duplicate writes, and leaves batch snapshots untouched", async () => {
    expect(migrationNames).toContain("014_status_observation_corrections.sql");
    expect(migrationNames).toContain("015_status_import_profiles.sql");
    expect(migrationNames).toContain("016_revision_attachments.sql");
    await prepareStatusPromotion();
    const input = { name: "Profil", mapping: statusMapping, fileSelection: { format: "CSV", delimiter: ";" } };
    const profile = await saveImportProfile(db, agencyCoordinator, workspace, input);
    expect((await listImportProfiles(db, agencyCoordinator, workspace)).profiles).toEqual([profile]);
    const batch = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12;OK;profile-row"], profile.mapping);
    const changed = await saveImportProfile(db, agencyCoordinator, workspace, { ...input, mapping: { ...statusMapping, statuses: { OK: "ISSUE" } }, expectedVersion: 1 }, profile.id);
    expect(changed.version).toBe(2);
    await expect(saveImportProfile(db, agencyCoordinator, workspace, { ...input, expectedVersion: 1 }, profile.id)).rejects.toBeInstanceOf(ImportConflictError);
    await expect(saveImportProfile(db, agencyCoordinator, workspace, input)).rejects.toBeInstanceOf(ImportConflictError);
    expect((await listImportProfiles(db, agencyCoordinator, workspace)).profiles[0]).toEqual(changed);
    expect((await getStatusImport(db, agencyCoordinator, batch.id)).mapping).toEqual(statusMapping);
    for (const [user, scope] of [[agencyCoordinator, foreignWorkspace], [unassignedCoordinator, workspace], [reader, workspace]] as const) {
      await expect(listImportProfiles(db, user, scope)).rejects.toBeInstanceOf(ImportForbiddenError);
      await expect(saveImportProfile(db, user, scope, input)).rejects.toBeInstanceOf(ImportForbiddenError);
      await expect(saveImportProfile(db, user, scope, { ...input, expectedVersion: 2 }, profile.id)).rejects.toBeInstanceOf(ImportForbiddenError);
    }
    await assignAgencyCoordinator(db, agencyAdmin, { workspaceSlug: "approval-client-b", email: "agency-coordinator@example.test" });
    await expect(saveImportProfile(db, agencyCoordinator, foreignWorkspace, { ...input, expectedVersion: 2 }, profile.id)).rejects.toBeInstanceOf(ImportConflictError);
    expect((await listImportProfiles(db, agencyCoordinator, foreignWorkspace)).profiles).toEqual([]);
    await expect(saveImportProfile(db, agencyCoordinator, workspace, { ...input, mapping: { ...statusMapping, correction: { expectedObservationId: randomUUID(), reason: "Důvod opravy pozorování" } } })).rejects.toThrow();
    await expect(saveImportProfile(db, agencyCoordinator, workspace, { ...input, fileSelection: { format: "XLSX" } })).rejects.toThrow();
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id = $1 AND workspace_id = $2", [agencyCoordinator, workspace]);
    await expect(listImportProfiles(db, agencyCoordinator, workspace)).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(saveImportProfile(db, agencyCoordinator, workspace, { ...input, expectedVersion: 2 }, profile.id)).rejects.toBeInstanceOf(ImportForbiddenError);
  });
  it("appends an audited correction, preserves lineage and replays even after a later correction", async () => {
    await prepareStatusPromotion();
    const original = "IMPORT-001;BIL;00123;2026-01-12;OK;record-1";
    await statusCommit((await statusPreview([original])).id);
    const old = (await listStatusObservations(db, agencyCoordinator, workspace)).observations[0];
    const oldId = old.id!;
    const mapping = { ...statusMapping, correction: { expectedObservationId: oldId, reason: "Oprava chybného statusu." } };
    const corrected = original.replace(";OK;", ";ISSUE;");
    const preview = await statusPreview([corrected], mapping);
    expect(preview.rows[0]).toMatchObject({ correctionOf: oldId, errors: [], duplicate: false });
    const command = { expectedVersion: 1, idempotencyKey: randomUUID(), mode: "ATOMIC" as const };
    expect(await commitStatusImport(db, agencyCoordinator, preview.id, command)).toMatchObject({ insertedCount: 1 });
    expect(await commitStatusImport(db, agencyCoordinator, preview.id, command)).toMatchObject({ insertedCount: 1 });
    let history = (await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations;
    expect(history).toHaveLength(2);
    const first = history.find((item) => item.id === oldId)!;
    const second = history.find((item) => item.correctionOf === oldId)!;
    const secondId = second.id!;
    expect(first).toMatchObject({ status: "OK", superseded: true, correctedBy: second.id });
    expect(second).toMatchObject({ status: "ISSUE", correctionReason: mapping.correction.reason, committedBy: agencyCoordinator, superseded: false });
    expect(second.importedAt!.getTime()).toBeGreaterThanOrEqual(first.importedAt!.getTime());
    expect((await listStatusObservations(db, agencyCoordinator, workspace)).observations).toMatchObject([{ id: secondId, status: "ISSUE" }]);
    const nextMapping = { ...statusMapping, correction: { expectedObservationId: secondId, reason: "Další zdokumentovaná oprava." } };
    await statusCommit((await statusPreview([original], nextMapping)).id);
    history = (await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations;
    expect(history).toHaveLength(3);
    expect((await listStatusObservations(db, agencyCoordinator, workspace)).observations).toMatchObject([{ status: "OK", correctionOf: secondId }]);
    const replay = await statusPreview([corrected], mapping);
    expect(replay.counts).toMatchObject({ errors: 0, duplicates: 1 });
    expect(await statusCommit(replay.id)).toMatchObject({ insertedCount: 0, duplicateCount: 1 });
    await expect(engine.query("UPDATE status_observations SET correction_reason = 'changed' WHERE id = $1", [secondId])).rejects.toThrow("append-only");
  });

  it("rejects stale, conflicting and ambiguous corrections atomically", async () => {
    await prepareStatusPromotion();
    const original = "IMPORT-001;BIL;00123;2026-01-12T10:00:00Z;OK;record-2";
    await statusCommit((await statusPreview([original])).id);
    const old = (await listStatusObservations(db, agencyCoordinator, workspace)).observations[0];
    const mapping = { ...statusMapping, correction: { expectedObservationId: old.id!, reason: "Oprava chybného statusu." } };
    const issue = original.replace(";OK;", ";ISSUE;");
    const unknown = original.replace(";OK;", ";UNKNOWN;");
    const stale = await statusPreview([unknown], mapping);
    expect((await statusPreview([original], mapping)).rows[0].errors.join()).toContain("nemění obsah");
    expect((await statusPreview([issue.replace("record-2", "")], mapping)).rows[0].errors.join()).toContain("ID záznamu zdroje");
    await statusCommit((await statusPreview([issue], mapping)).id);
    expect((await statusPreview([original])).rows[0].errors.join()).toContain("opravu");
    await expect(statusCommit(stale.id)).rejects.toBeInstanceOf(ImportConflictError);
    expect((await statusPreview([unknown], mapping)).rows[0].errors.join()).toContain("zastaralá");
    const alteredReason = { ...mapping, correction: { ...mapping.correction, reason: "Jiné zdůvodnění opravy." } };
    expect((await statusPreview([issue], alteredReason)).rows[0].errors.join()).toContain("konfliktní");
    await expect(statusPreview([issue, issue], mapping)).rejects.toThrow("právě jeden");
    const current = (await listStatusObservations(db, agencyCoordinator, workspace)).observations[0];
    const other = "IMPORT-001;BIL;00123;2026-01-13T10:00:00Z;OK;other";
    await statusCommit((await statusPreview([other])).id);
    const conflicting = issue.replace("2026-01-12", "2026-01-13");
    const result = await statusPreview([conflicting], { ...mapping, correction: { ...mapping.correction, expectedObservationId: current.id! } });
    expect(result.rows[0].errors.join()).toContain("rozporné");
    await expect(statusCommit(result.id)).rejects.toThrow("žádný řádek");
    expect((await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations).toHaveLength(3);
  });

  it("enforces correction workspace, source and record ownership and authorization", async () => {
    await prepareStatusPromotion();
    const original = "IMPORT-001;BIL;00123;2026-01-12;OK;record-3";
    await statusCommit((await statusPreview([original])).id);
    const old = (await listStatusObservations(db, agencyCoordinator, workspace)).observations[0];
    const mapping = { ...statusMapping, correction: { expectedObservationId: old.id!, reason: "Oprava chybného statusu." } };
    const issue = original.replace(";OK;", ";ISSUE;");
    for (const [row, map] of [[issue.replace("record-3", "record-4"), mapping], [issue, { ...mapping, sourceSystem: "other" }]] as const) {
      expect((await statusPreview([row], map)).rows[0].errors.join()).toContain("neodpovídá");
    }
    await expect(previewStatusImport(db, unassignedCoordinator, workspace, statusCsv([issue]), { format: "CSV" }, mapping)).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(previewStatusImport(db, agencyCoordinator, foreignWorkspace, statusCsv([issue]), { format: "CSV" }, mapping)).rejects.toBeInstanceOf(ImportForbiddenError);
    const preview = await statusPreview([issue], mapping);
    await expect(commitStatusImport(db, unassignedCoordinator, preview.id, { expectedVersion: 1, idempotencyKey: randomUUID(), mode: "ATOMIC" })).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(engine.query(
      `INSERT INTO status_observations
       (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,content_hash,dedup_key,
        source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at,correction_of,correction_reason)
       SELECT o.workspace_id,o.promotion_id,o.revision_id,o.store_id,$2,2,o.source_system,'other-record',o.content_hash,'id:other-record',
        o.source_status,o.status,o.observed_at,o.observed_date,o.time_precision,o.original_time,o.original_timezone,o.revision_known,b.received_at,o.id,'Pokus o cizí záznam'
       FROM status_observations o JOIN status_import_batches b ON b.id = $2 WHERE o.id = $1`, [old.id!, preview.id],
    )).rejects.toMatchObject({ code: "23503" });
    expect((await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations).toHaveLength(1);
  });

  it("uses observation time after correction and ignores superseded statuses when checking new records", async () => {
    await prepareStatusPromotion();
    const original = "IMPORT-001;BIL;00123;2026-01-12T10:00:00Z;OK;record-5";
    await statusCommit((await statusPreview([original])).id);
    const old = (await listStatusObservations(db, agencyCoordinator, workspace)).observations[0];
    await statusCommit((await statusPreview(["IMPORT-001;BIL;00123;2026-01-14T10:00:00Z;OK;newer"])).id);
    const mapping = { ...statusMapping, correction: { expectedObservationId: old.id!, reason: "Oprava chybného statusu." } };
    await statusCommit((await statusPreview([original.replace(";OK;", ";ISSUE;")], mapping)).id);
    expect((await listStatusObservations(db, agencyCoordinator, workspace)).observations).toMatchObject([{ sourceRecordId: "newer", status: "OK" }]);
    const sameAsCorrected = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12T10:00:00Z;ISSUE;new-source"]);
    expect(sameAsCorrected.counts.errors).toBe(0);
    const conflictsWithCorrected = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12T10:00:00Z;OK;conflict"]);
    expect(conflictsWithCorrected.rows[0].errors.join()).toContain("rozporné");
  });

  it("projects reason and safe evidence in latest/history and rejects unsafe evidence at preview", async () => {
    await prepareStatusPromotion();
    const columns = { ...statusMapping.columns, reason_code: "reason_code", reason_text: "reason_text", evidence_url: "evidence_url" };
    const previewEvidence = (values: string[]) => previewStatusImport(db, agencyCoordinator, workspace,
      Buffer.from("promotion_code;chain_code;store_code;observed_at;status;source_record_id;reason_code;reason_text;evidence_url\n"
        + values.map((value, index) => `IMPORT-001;BIL;00123;2026-01-12;ISSUE;evidence-${index};NO_POS;Missing display;${value}`).join("\n")),
      { format: "CSV", delimiter: ";" }, { ...statusMapping, columns });
    const evidenceUrl = "https://example.test/evidence/123";
    const preview = await previewEvidence([evidenceUrl]);
    expect(preview.counts.errors).toBe(0);
    await statusCommit(preview.id);
    for (const history of [false, true]) {
      expect((await listStatusObservations(db, agencyCoordinator, workspace, 1, history)).observations).toMatchObject([
        { reasonCode: "NO_POS", reasonText: "Missing display", evidenceUrl },
      ]);
      await expect(listStatusObservations(db, unassignedCoordinator, workspace, 1, history)).rejects.toBeInstanceOf(ImportForbiddenError);
    }
    const invalid = await previewEvidence(["javascript:alert(1)", "data:text/plain,unsafe", "file:///private", "ftp://example.test/file", "https://user:secret@example.test/path", "https://example.test/?token=secret", "https://example.test/#token=secret"]);
    expect(invalid.counts.errors).toBe(7);
    for (const row of invalid.rows) expect(row.errors.join()).toContain("HTTP(S)");
    await expect(statusCommit(invalid.id)).rejects.toThrow("žádný řádek");
  });
  it("uses only latest-day precision to select agency overview candidates while preserving history", async () => {
    const { id: promotionId, revisionId } = await prepareStatusPromotion();
    const storeId = (await engine.query<{ id: string }>(
      "SELECT store_id AS id FROM promotion_revision_stores WHERE promotion_revision_id=$1", [revisionId],
    )).rows[0].id;
    async function insertObservation(
      promotionId: string,
      revisionId: string,
      status: "OK" | "ISSUE",
      sourceRecordId: string,
      precision: "DATE" | "TIMESTAMP",
      observedDate: string,
      observedAt: string | null,
      revisionKnown = true,
      metadata = { source: "synthetic", reason: null as string | null, evidence: null as string | null },
    ) {
      const batchId = randomUUID();
      const observationId = randomUUID();
      await engine.query("BEGIN");
      try {
        await engine.query(`INSERT INTO status_import_batches
          (id,workspace_id,created_by,source_system,mapping_snapshot,mapping_version,parsing_snapshot,file_sha256,received_at)
          VALUES ($1,$2,$3,$4,'{}',1,'{}',repeat('a',64),now())`, [batchId, workspace, agencyCoordinator, metadata.source]);
        await engine.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')", [batchId, workspace]);
        await engine.query("UPDATE status_import_batches SET sealed=true WHERE id=$1", [batchId]);
        await engine.query(`INSERT INTO status_observations
          (id,workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,content_hash,dedup_key,
           source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at,
           correction_of,correction_reason,evidence_url,reason_code,reason_text)
          SELECT $1,$2,$3,$4,$5,$6,2,$13,$7,repeat('b',64),$7,$8,$8,$9::timestamptz,$10::date,$11,$10,$12,$17,
            received_at,NULL,NULL,$14,$15,$16 FROM status_import_batches WHERE id=$6`,
          [observationId, workspace, promotionId, (await engine.query<{ id: string }>("SELECT accepted_revision_id AS id FROM promotions WHERE id=$1", [promotionId])).rows[0].id,
            storeId, batchId, sourceRecordId, status, observedAt, observedDate, precision, precision === "TIMESTAMP" ? "Z" : null,
            metadata.source, metadata.evidence, "REASON", metadata.reason, revisionKnown]);
        await engine.query("UPDATE status_import_batches SET status='COMMITTED',version=2,committed_at=now(),committed_by=$2,commit_key=$3 WHERE id=$1",
          [batchId, agencyCoordinator, randomUUID()]);
        await engine.query("COMMIT");
      } catch (error) {
        await engine.query("ROLLBACK");
        throw error;
      }
    }

    await insertObservation(promotionId, revisionId, "OK", "old-date", "DATE", "2026-01-01", null, false);
    await insertObservation(promotionId, revisionId, "OK", "earlier-timestamp", "TIMESTAMP", "2026-01-03", "2026-01-03T09:00:00Z", false);
    await insertObservation(promotionId, revisionId, "ISSUE", "latest-timestamp", "TIMESTAMP", "2026-01-03", "2026-01-03T10:00:00Z");
    const latest = await listStatusObservations(db, agencyCoordinator, workspace);
    expect(latest.observations).toHaveLength(1);
    expect(latest.observations[0]).toMatchObject({
      status: "ISSUE", conflict: false, metadataAmbiguous: false, observedAt: new Date("2026-01-03T10:00:00Z"),
      observedDate: "2026-01-03", revisionKnown: true, sourceRecordId: "latest-timestamp",
    });
    const history = await listStatusObservations(db, agencyCoordinator, workspace, 1, true);
    expect(history.observations).toHaveLength(3);
    expect(history.observations.find((row) => row.sourceRecordId === "earlier-timestamp")).toMatchObject({
      status: "OK", conflict: false, metadataAmbiguous: false, revisionKnown: false,
    });
    expect(history.observations.find((row) => row.sourceRecordId === "latest-timestamp")).toMatchObject({
      status: "ISSUE", conflict: false, metadataAmbiguous: false, revisionKnown: true,
    });

    const newestDatePrecision = await prepareStatusPromotion("IMPORT-002");
    await insertObservation(newestDatePrecision.id, newestDatePrecision.revisionId, "OK", "older-date", "DATE", "2026-01-01", null);
    await insertObservation(newestDatePrecision.id, newestDatePrecision.revisionId, "OK", "same-day-date", "DATE", "2026-01-03", null);
    await insertObservation(newestDatePrecision.id, newestDatePrecision.revisionId, "ISSUE", "same-day-timestamp", "TIMESTAMP", "2026-01-03", "2026-01-03T10:00:00Z");
    const datePrecisionOverview = await listStatusObservations(db, agencyCoordinator, workspace);
    expect(datePrecisionOverview.observations.find((row) => row.promotionCode === "IMPORT-002")).toMatchObject({
      status: null, conflict: true, metadataAmbiguous: true, observedAt: null, observedDate: "2026-01-03",
    });
    const datePrecisionHistory = await listStatusObservations(db, agencyCoordinator, workspace, 1, true);
    const datePrecisionEvents = datePrecisionHistory.observations.filter((row) => row.promotionCode === "IMPORT-002");
    expect(datePrecisionEvents).toHaveLength(3);
    expect(datePrecisionEvents.find((row) => row.sourceRecordId === "older-date")).toMatchObject({
      conflict: false, metadataAmbiguous: false, revisionKnown: true,
    });
    expect(datePrecisionEvents.filter((row) => row.sourceRecordId !== "older-date").every(
      (row) => row.conflict && row.metadataAmbiguous,
    )).toBe(true);
    await assignAgencyCoordinator(db, agencyAdmin, { workspaceSlug: "approval-client-b", email: "agency-coordinator@example.test" });
    await expect(listStatusObservations(db, agencyCoordinator, foreignWorkspace)).resolves.toMatchObject({ observations: [] });
    await expect(listStatusObservations(db, unassignedCoordinator, workspace)).rejects.toBeInstanceOf(ImportForbiddenError);
  });
  it("masks non-conflicting DATE/TIMESTAMP candidate metadata without changing the shared status", async () => {
    const promotion = await prepareStatusPromotion();
    const observedDate = "2026-01-13";
    const storeId = (await engine.query<{ id: string }>(
      "SELECT store_id AS id FROM promotion_revision_stores WHERE promotion_revision_id=$1 LIMIT 1", [promotion.revisionId],
    )).rows[0].id;
    async function insert(source: string, precision: "DATE" | "TIMESTAMP", observedAt: string | null, reason: string, evidence: string) {
      const batchId = randomUUID();
      await engine.query("BEGIN");
      await engine.query(`INSERT INTO status_import_batches
        (id,workspace_id,created_by,source_system,mapping_snapshot,mapping_version,parsing_snapshot,file_sha256,received_at)
        VALUES ($1,$2,$3,$4,'{}',1,'{}',repeat('a',64),now())`, [batchId, workspace, agencyCoordinator, source]);
      await engine.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')", [batchId, workspace]);
      await engine.query("UPDATE status_import_batches SET sealed=true WHERE id=$1", [batchId]);
      await engine.query(`INSERT INTO status_observations
        (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,content_hash,dedup_key,source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at,reason_code,reason_text,evidence_url)
        SELECT $1,$2,$3,$4,$5,2,$6,$7,repeat('b',64),$7,'OK','OK',$8::timestamptz,$9::date,$10,$9,$11,true,received_at,'OTHER',$12,$13
        FROM status_import_batches WHERE id=$5`,
        [workspace, promotion.id, promotion.revisionId, storeId, batchId, source, randomUUID(), observedAt, observedDate, precision, precision === "TIMESTAMP" ? "Z" : null, reason, evidence]);
      await engine.query("UPDATE status_import_batches SET status='COMMITTED',version=2,committed_at=now(),committed_by=$2,commit_key=$3 WHERE id=$1", [batchId, agencyCoordinator, randomUUID()]);
      await engine.query("COMMIT");
    }
    await insert("source-date", "DATE", null, "Date reason", "https://example.test/date");
    await insert("source-timestamp", "TIMESTAMP", "2026-01-13T10:00:00Z", "Timestamp reason", "https://example.test/time");
    const current = (await listStatusObservations(db, agencyCoordinator, workspace)).observations;
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ id: null, status: "OK", conflict: false, metadataAmbiguous: true, observedAt: null, observedDate, sourceSystem: null, sourceRecordId: null, importedAt: null, receivedAt: null, committedBy: null, reasonCode: null, reasonText: null, evidenceUrl: null });
    const history = (await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations;
    expect(history).toHaveLength(2);
    expect(history.every((row) => row.metadataAmbiguous && row.status === "OK" && row.id && row.sourceSystem && row.sourceRecordId && row.evidenceUrl && row.reasonText)).toBe(true);
  });
  it("previews without observations, freezes mapping and labels missing revision; deduplicates file/reimport and retries", async () => {
    await prepareStatusPromotion();
    const row = "IMPORT-001;BIL;00123;2026-01-12;UNKNOWN;external-1";
    const preview = await statusPreview([row, row]);
    expect(preview.counts).toEqual({ total: 2, errors: 0, warnings: 0, duplicates: 1, ready: 1 });
    expect(preview.rows[0].normalized).toMatchObject({ revisionKnown: false, observedAt: null, observedDate: "2026-01-12", precision: "DATE", storeCode: "00123" });
    expect((await engine.query("SELECT * FROM status_observations")).rows).toHaveLength(0);
    const command = { expectedVersion: 1, idempotencyKey: randomUUID(), mode: "ATOMIC" as const };
    expect(await commitStatusImport(db, agencyCoordinator, preview.id, command)).toMatchObject({ status: "COMMITTED", version: 2, insertedCount: 1, duplicateCount: 1, mapping: statusMapping });
    expect(await commitStatusImport(db, agencyCoordinator, preview.id, command)).toMatchObject({ insertedCount: 1 });
    const replay = await statusPreview([row]);
    expect(replay.counts.duplicates).toBe(1);
    expect(await statusCommit(replay.id)).toMatchObject({ insertedCount: 0, duplicateCount: 1 });
    const conflict = await statusPreview([row.replace("UNKNOWN", "OK")]);
    expect(conflict.rows[0].errors.join()).toContain("opravu");
    await expect(statusCommit(conflict.id)).rejects.toThrow("žádný řádek");
    expect((await engine.query("SELECT * FROM status_observations")).rows).toHaveLength(1);
    const withoutId = "IMPORT-001;BIL;00123;2026-01-13;OK;";
    const hashed = await statusPreview([withoutId]);
    await statusCommit(hashed.id);
    const hashedReplay = await statusPreview([withoutId]);
    expect(hashedReplay.counts.duplicates).toBe(1);
    expect(await statusCommit(hashedReplay.id)).toMatchObject({ insertedCount: 0 });
    expect(hashed.fileSelection).toEqual({ format: "CSV", delimiter: ";" });
    const foreignBatch = (await engine.query<{ id: string }>(
      `INSERT INTO status_import_batches (workspace_id,created_by,source_system,mapping_snapshot,mapping_version,parsing_snapshot,file_sha256,received_at)
       VALUES ($1,$2,'synthetic','{}',1,'{}',repeat('a',64),now()) RETURNING id`, [foreignWorkspace, requester],
    )).rows[0];
    await engine.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')", [foreignBatch.id, foreignWorkspace]);
    await engine.query("UPDATE status_import_batches SET sealed = true WHERE id = $1", [foreignBatch.id]);
    await expect(engine.query(
      `INSERT INTO status_observations (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,content_hash,dedup_key,source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at)
      SELECT $1,observation.promotion_id,observation.revision_id,observation.store_id,$2,2,observation.source_system,'fk-test',observation.content_hash,'id:fk-test',observation.source_status,observation.status,observation.observed_at,observation.observed_date,observation.time_precision,observation.original_time,observation.original_timezone,observation.revision_known,batch.received_at
       FROM status_observations observation JOIN status_import_batches batch ON batch.id = $2 LIMIT 1`, [foreignWorkspace, foreignBatch.id],
    )).rejects.toMatchObject({ code: "23503" });
    await expect(engine.query("UPDATE status_observations SET status = 'OK'")).rejects.toThrow("append-only");
    await expect(engine.query("DELETE FROM status_observations")).rejects.toThrow("append-only");
    await expect(engine.query("UPDATE status_import_rows SET feedback = '{}'::jsonb")).rejects.toThrow("append-only");
    await expect(engine.query("UPDATE status_import_batches SET mapping_snapshot = '{}'::jsonb")).rejects.toThrow("immutable");
  });

  it("denies requester, admin, unassigned/foreign coordinator and revoked access", async () => {
    await prepareStatusPromotion();
    const bytes = statusCsv(["IMPORT-001;BIL;00123;2026-01-12;OK;a"]);
    for (const actor of [requester, agencyAdmin, unassignedCoordinator, foreignRequester]) {
      await expect(inspectStatusImport(db, actor, workspace, bytes, { format: "CSV" })).rejects.toBeInstanceOf(ImportForbiddenError);
    }
    await expect(listImportWorkspaces(db, agencyAdmin)).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(listImportWorkspaces(db, requester)).rejects.toBeInstanceOf(ImportForbiddenError);
    expect(await listImportWorkspaces(db, unassignedCoordinator)).toEqual([]);
    await expect(inspectStatusImport(db, agencyCoordinator, foreignWorkspace, bytes, { format: "CSV" })).rejects.toBeInstanceOf(ImportForbiddenError);
    const preview = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12;OK;a"]);
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id = $1", [agencyCoordinator]);
    await expect(statusCommit(preview.id)).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(getStatusImport(db, agencyCoordinator, preview.id)).rejects.toBeInstanceOf(ImportForbiddenError);
    await expect(listStatusObservations(db, agencyCoordinator, workspace)).rejects.toBeInstanceOf(ImportForbiddenError);
  });

  it("blocks invalid scope, status, future time, revision and unmapped Czech status atomically", async () => {
    await prepareStatusPromotion();
    const preview = await statusPreview([
      "IMPORT-001;BIL;00123;2026-01-12;OK;valid",
      "FOREIGN;BIL;00123;2026-01-12;OK;foreign",
      "IMPORT-001;BIL;99999;2026-01-12;OK;store",
      "IMPORT-001;BIL;00123;2026-01-12;Hotovo;status",
      "IMPORT-001;BIL;00123;2999-01-12;OK;future",
      "IMPORT-001;BIL;00123;2026-01-12T10:00:00;OK;local",
    ]);
    expect(preview.counts.errors).toBe(5);
    await expect(statusCommit(preview.id)).rejects.toThrow("žádný řádek");
    expect((await engine.query("SELECT * FROM status_observations")).rows).toHaveLength(0);
    const bytes = Buffer.from("promotion_code;chain_code;store_code;observed_at;status;promotion_revision\nIMPORT-001;BIL;00123;2026-01-12;OK;999");
    const badRevision = await previewStatusImport(db, agencyCoordinator, workspace, bytes, { format: "CSV" }, {
      ...statusMapping, columns: { promotion_code: "promotion_code", chain_code: "chain_code", store_code: "store_code", observed_at: "observed_at", status: "status", promotion_revision: "promotion_revision" },
    });
    expect(badRevision.rows[0].errors.join()).toContain("historie");
    const translated = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12;Hotovo;translated"], { ...statusMapping, statuses: { Hotovo: "OK" } });
    expect(translated.counts.errors).toBe(0);
  });

  it("requires audited acknowledgement, checks version and keeps observed time ahead of arrival time", async () => {
    await prepareStatusPromotion();
    const outside = await statusPreview(["IMPORT-001;BIL;00123;2026-02-01;ISSUE;outside"]);
    expect(outside.counts.warnings).toBe(1);
    await expect(statusCommit(outside.id)).rejects.toThrow("zdůvodnění");
    expect(await statusCommit(outside.id, "Kontrola po ukončení na žádost klienta.")).toMatchObject({ acknowledgement: "Kontrola po ukončení na žádost klienta." });
    const older = await statusPreview(["IMPORT-001;BIL;00123;2026-01-12;OK;older"]);
    await expect(commitStatusImport(db, agencyCoordinator, older.id, { expectedVersion: 2, idempotencyKey: randomUUID(), mode: "ATOMIC" })).rejects.toBeInstanceOf(ImportConflictError);
    await statusCommit(older.id);
    expect((await listStatusObservations(db, agencyCoordinator, workspace)).observations).toMatchObject([{ status: "ISSUE", observedDate: "2026-02-01" }]);
    expect((await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations).toHaveLength(2);
    const equal = await statusPreview(["IMPORT-001;BIL;00123;2026-02-01;OK;other-source"], { ...statusMapping, sourceSystem: "other" });
    expect(equal.rows[0].errors.join()).toContain("rozporné");
  });

  it("rechecks conflicts at commit and rolls back an insert if a later row fails", async () => {
    await prepareStatusPromotion();
    const before = await statusPreview(["IMPORT-001;BIL;00123;2026-01-10T10:00:00Z;OK;first", "IMPORT-001;BIL;00123;2026-01-11T10:00:00Z;OK;second"]);
    const racing = await statusPreview(["IMPORT-001;BIL;00123;2026-01-11T10:00:00Z;ISSUE;race"], { ...statusMapping, sourceSystem: "other" });
    await statusCommit(racing.id);
    await expect(statusCommit(before.id)).rejects.toThrow("rozporné");
    expect((await engine.query("SELECT * FROM status_observations")).rows).toHaveLength(1);
    expect((await getStatusImport(db, agencyCoordinator, before.id)).status).toBe("PREVIEW");
    const scope = await statusPreview(["IMPORT-001;BIL;00123;2026-01-09;OK;scope"]);
    const promotionId = scope.rows[0].normalized!.promotionId;
    await appendPromotionDraftRevision(db, requester, promotionId, promotionRevisionInputSchema.parse({
      expectedVersion: 1, changeReason: "Změna zadání pro ověření rozsahu importu.", title: "Nové zadání", productName: "Káva", type: "CDU",
      startDate: "2026-01-01", endDate: "2026-01-31", panelRevisionId, questionnaire: { mode: "NONE" },
    }));
    const next = await submitPromotionForApproval(db, requester, promotionId, 2);
    await decideApprovalRequest(db, approverA, next.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const acceptance = (await engine.query<{ id: string }>("SELECT id FROM agency_acceptances WHERE revision_id = $1", [next.revisionId])).rows[0];
    await decideAgencyAcceptance(db, agencyCoordinator, acceptance.id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, acceptance.id, { expectedVersion: 2, status: "ACCEPTED" });
    await expect(statusCommit(scope.id)).rejects.toBeInstanceOf(ImportConflictError);
    const knownMapping = { ...statusMapping, columns: { ...statusMapping.columns, promotion_revision: "promotion_revision" } };
    const historical = await previewStatusImport(db, agencyCoordinator, workspace, Buffer.from("promotion_code;chain_code;store_code;observed_at;status;source_record_id;promotion_revision\nIMPORT-001;BIL;00123;2026-01-08;NOT_APPLICABLE;historical;1"), { format: "CSV" }, knownMapping);
    expect(historical.rows[0].normalized).toMatchObject({ revisionKnown: true, revisionId: scope.rows[0].normalized!.revisionId });
    await statusCommit(historical.id);
    expect((await listStatusObservations(db, agencyCoordinator, workspace, 1, true)).observations.find((row) => row.status === "NOT_APPLICABLE")).toMatchObject({ revisionNo: 1, currentScope: false, revisionKnown: true });
  });

  it("imports the chosen XLSX sheet atomically, checks questionnaire revision and rechecks source-ID conflicts", async () => {
    await prepareStatusPromotion();
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Neimportovat").addRow(["jiná data"]);
    const sheet = workbook.addWorksheet("Statusy");
    sheet.addRow(["promotion_code", "chain_code", "store_code", "observed_at", "status", "source_record_id"]);
    sheet.addRow(["IMPORT-001", "BIL", "00123", "2026-01-03T10:00:00+01:00", "OK", "xlsx-1"]);
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    const preview = await previewStatusImport(db, agencyCoordinator, workspace, bytes, { format: "XLSX", worksheet: "Statusy" }, statusMapping);
    expect(preview.counts).toMatchObject({ total: 1, errors: 0 });
    expect(preview.fileSelection).toEqual({ format: "XLSX", worksheet: "Statusy" });
    expect(await statusCommit(preview.id)).toMatchObject({ insertedCount: 1 });
    expect((await engine.query<{ hash: string }>("SELECT file_sha256 AS hash FROM status_import_batches WHERE id = $1", [preview.id])).rows[0].hash).toBe(createHash("sha256").update(bytes).digest("hex"));
    const first = await statusPreview(["IMPORT-001;BIL;00123;2026-01-05;OK;race-id"]);
    const second = await statusPreview(["IMPORT-001;BIL;00123;2026-01-06;OK;race-id"]);
    await statusCommit(first.id);
    await expect(statusCommit(second.id)).rejects.toThrow("opravu");
    const invalidQuestionnaire = await previewStatusImport(db, agencyCoordinator, workspace,
      Buffer.from("promotion_code;chain_code;store_code;observed_at;status;source_record_id;questionnaire_revision\nIMPORT-001;BIL;00123;2026-01-07;OK;questionnaire;1"),
      { format: "CSV" }, { ...statusMapping, columns: { ...statusMapping.columns, questionnaire_revision: "questionnaire_revision" } });
    expect(invalidQuestionnaire.rows[0].errors.join()).toContain("nemá dotazník");
  });
});

let engine: PGlite;
let db: Database;
let admin: string;
let requester: string;
let approverA: string;
let approverB: string;
let reader: string;
let foreignRequester: string;
let agencyAdmin: string;
let agencyCoordinator: string;
let unassignedCoordinator: string;
let workspace: string;
let foreignWorkspace: string;
let chainId: string;
let storeId: string;
let panelRevisionId: string;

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
     VALUES ('approval-admin@example.test', 'synthetic', 'Klientský správce'),
            ('approval-requester@example.test', 'synthetic', 'Zadavatel'),
            ('approval-a@example.test', 'synthetic', 'Schvalovatel A'),
            ('approval-b@example.test', 'synthetic', 'Schvalovatel B'),
            ('approval-reader@example.test', 'synthetic', 'Čtenář'),
            ('approval-foreign@example.test', 'synthetic', 'Cizí zadavatel'),
            ('agency-admin@example.test', 'synthetic', 'Správce agentury'),
            ('agency-coordinator@example.test', 'synthetic', 'Koordinátor agentury'),
            ('agency-unassigned@example.test', 'synthetic', 'Nepřiřazený koordinátor') RETURNING id`,
  );
  [admin, requester, approverA, approverB, reader, foreignRequester, agencyAdmin, agencyCoordinator, unassignedCoordinator]
    = users.rows.map((user) => user.id);
  await engine.query(
    `INSERT INTO agency_memberships (user_id, role)
     VALUES ($1, 'agency_admin'), ($2, 'agency_coordinator'), ($3, 'agency_coordinator')`,
    [agencyAdmin, agencyCoordinator, unassignedCoordinator],
  );
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Approval workspace'), ('Foreign workspace') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Klient A', 'approval-client-a'), ($2, 'Klient B', 'approval-client-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspace, foreignWorkspace] = workspaces.rows.map((item) => item.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'client_admin'), ($3, $2, 'requester'),
            ($4, $2, 'approver'), ($5, $2, 'approver'),
            ($6, $2, 'reader'), ($7, $8, 'requester')`,
    [admin, workspace, requester, approverA, approverB, reader, foreignRequester, foreignWorkspace],
  );
  const chain = await createChain(db, requester, {
    workspaceId: workspace,
    code: "BIL",
    name: "Billa",
  });
  chainId = chain.id;
  const store = await createStore(db, requester, storeInputSchema.parse({
    workspaceId: workspace,
    chainId,
    storeCode: "00123",
    name: "Prodejna Praha",
    city: "Praha",
  }));
  storeId = store.id;
  const panel = await createStorePanel(db, requester, {
    workspaceId: workspace,
    name: "Panel Praha",
    storeIds: [storeId],
    acknowledgeUnserviceable: false,
  });
  panelRevisionId = panel.currentRevisionId;
}, 120_000);

afterEach(async () => {
  await engine.close();
});

async function createTestPromotion(options: {
  author?: string;
  withStores?: boolean;
  questionnaire?: "NONE" | "AUTO";
  questionnaireVersionId?: string;
  code?: string;
  title?: string;
  productName?: string;
  panelRevisionId?: string;
  startDate?: string;
  endDate?: string;
} = {}) {
  return createPromotion(db, options.author ?? requester, promotionInputSchema.parse({
    workspaceId: workspace,
    code: options.code ?? `APPROVAL-${Math.random().toString(16).slice(2, 10)}`,
    title: options.title ?? "Podzimní promoce",
    productName: options.productName ?? "Káva 250 g",
    type: "CDU",
    startDate: options.startDate ?? "2026-11-02",
    endDate: options.endDate ?? "2026-11-15",
    ...(options.panelRevisionId
      ? { panelRevisionId: options.panelRevisionId }
      : options.withStores === false ? {} : { panelRevisionId }),
    questionnaire: options.questionnaireVersionId
      ? { mode: "TEMPLATE", templateVersionId: options.questionnaireVersionId }
      : { mode: options.questionnaire ?? "NONE" },
  }));
}

async function configurePolicy(steps: {
  decisionMode: "ANY" | "ALL";
  approverUserIds: string[];
}[], chainIds = [chainId]) {
  return setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds, steps });
}

async function createAdditionalChainPanel(code: string) {
  const chain = await createChain(db, requester, { workspaceId: workspace, code, name: `Řetězec ${code}` });
  const store = await createStore(db, requester, storeInputSchema.parse({
    workspaceId: workspace,
    chainId: chain.id,
    storeCode: `${code}-001`,
    name: `Prodejna ${code}`,
    city: "Praha",
  }));
  return createStorePanel(db, requester, {
    workspaceId: workspace,
    name: `Panel ${code}`,
    storeIds: [store.id],
    acknowledgeUnserviceable: false,
  });
}

async function submit(promotionId: string) {
  return submitPromotionForApproval(db, requester, promotionId, 1);
}

async function approvePromotion(promotionId: string) {
  const submitted = await submit(promotionId);
  await decideApprovalRequest(db, approverA, submitted.requestId, { expectedVersion: 1, decision: "APPROVE" });
  const acceptance = await engine.query<{ id: string }>(
    "SELECT id FROM agency_acceptances WHERE revision_id = $1", [submitted.revisionId],
  );
  return { ...submitted, acceptanceId: acceptance.rows[0].id };
}

describe("client approval workflow", () => {
  it("creates one NOT_SENT agency acceptance atomically when the exact revision is finally approved", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await expect(engine.query(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [submitted.revisionId],
    )).resolves.toMatchObject({ rows: [] });

    await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1,
      decision: "APPROVE",
    });

    const acceptance = await engine.query<{ id: string; status: string; version: number }>(
      `SELECT id, status, version FROM agency_acceptances WHERE revision_id = $1`,
      [submitted.revisionId],
    );
    expect(acceptance.rows).toHaveLength(1);
    expect(acceptance.rows[0]).toMatchObject({ status: "NOT_SENT", version: 1 });
    await expect(engine.query(
      `SELECT to_status, actor_role FROM agency_acceptance_events
        WHERE acceptance_id = $1 AND version = 1`,
      [acceptance.rows[0].id],
    )).resolves.toMatchObject({ rows: [{ to_status: "NOT_SENT", actor_role: "SYSTEM" }] });
  });

  it("keeps the approver role read-only outside assigned approval decisions", async () => {
    await expect(createChain(db, approverA, {
      workspaceId: workspace,
      code: "NO-WRITE",
      name: "Nepovolený řetězec",
    })).rejects.toBeInstanceOf(WorkspaceForbiddenError);
    await expect(createStorePanel(db, approverA, {
      workspaceId: workspace,
      name: "Nepovolený panel",
      storeIds: [storeId],
      acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelForbiddenError);
    await expect(createPromotion(db, approverA, promotionInputSchema.parse({
      workspaceId: workspace,
      code: "NO-APPROVER-WRITE",
      title: "Nepovolená akce",
      productName: "Produkt",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
      questionnaire: { mode: "NONE" },
    }))).rejects.toBeInstanceOf(WorkspaceAccessError);
  });

  it("creates immutable policy versions and only client admins can configure them", async () => {
    const first = await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const second = await configurePolicy([{ decisionMode: "ALL", approverUserIds: [approverA, approverB] }]);

    expect(first?.versionNo).toBe(1);
    expect(second?.versionNo).toBe(2);
    await expect(engine.query(
      "UPDATE approval_policy_versions SET steps = '[]'::jsonb WHERE id = $1", [first?.id],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      `UPDATE approval_policy_heads SET policy_version_id = $1
        WHERE workspace_id = $2 AND promotion_type = 'CDU'`,
      [first?.id, workspace],
    )).rejects.toThrow("newer version");
    await expect(setApprovalPolicy(db, requester, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [approverA] }],
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await expect(setApprovalPolicy(db, admin, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [reader] }],
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(setApprovalPolicy(db, admin, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [foreignRequester] }],
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(getApprovalPolicyContext(db, requester, workspace, "CDU"))
      .resolves.toMatchObject({
        policy: { versionNo: 2, chainIds: [chainId], chains: [{ code: "BIL" }] },
        chainOptions: [],
        approverOptions: [],
      });
    await expect(getApprovalPolicyContext(db, admin, workspace, "CDU"))
      .resolves.toMatchObject({ chainOptions: [{ id: chainId, code: "BIL" }] });
  });

  it("requires a non-empty same-workspace chain scope and seals it with each policy version", async () => {
    const steps = [{ decisionMode: "ANY" as const, approverUserIds: [approverA] }];
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [], steps }))
      .rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [chainId, chainId], steps }))
      .rejects.toBeInstanceOf(ApprovalValidationError);
    const foreignChain = await createChain(db, foreignRequester, {
      workspaceId: foreignWorkspace, code: "FOR", name: "Cizí řetězec",
    });
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [foreignChain.id], steps }))
      .rejects.toThrow("pouze řetězce z tohoto pracovního prostoru");

    const policy = await configurePolicy(steps);
    await expect(engine.query(
      "INSERT INTO approval_policy_version_chains (policy_version_id, workspace_id, chain_id) VALUES ($1, $2, $3)",
      [policy?.id, workspace, chainId],
    )).rejects.toThrow("before scope sealing");
    await expect(engine.query(
      "UPDATE approval_policy_version_chains SET chain_id = $1 WHERE policy_version_id = $2",
      [foreignChain.id, policy?.id],
    )).rejects.toThrow("immutable");
  });

  it("blocks mixed-chain revisions unless every chain is explicitly included", async () => {
    const secondPanel = await createAdditionalChainPanel("SEC");
    const promotion = await createTestPromotion({ panelRevisionId: secondPanel.currentRevisionId });
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    await expect(submit(promotion.id)).rejects.toThrow("nepokrývá všechny řetězce této revize");
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM approval_requests WHERE revision_id = $1", [promotion.revisionId],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });

    const expanded = await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, secondPanel.currentRevision.members[0].chainId],
    );
    await expect(submit(promotion.id)).resolves.toMatchObject({ revisionId: promotion.revisionId });
    await expect(getPromotionApprovalOverview(db, approverA, promotion.id))
      .resolves.toMatchObject({
        policyVersionNo: expanded?.versionNo,
        chainScope: [{ code: "SEC" }],
      });
  });

  it("freezes only the chains used by the submitted revision", async () => {
    const additionalPanel = await createAdditionalChainPanel("EXTRA");
    const promotion = await createTestPromotion();
    await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, additionalPanel.currentRevision.members[0].chainId],
    );

    await submit(promotion.id);
    await expect(getPromotionApprovalOverview(db, approverA, promotion.id))
      .resolves.toMatchObject({ chainScope: [{ code: "BIL" }] });
  });

  it("does not expand an existing policy when a new workspace chain is created", async () => {
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const laterPanel = await createAdditionalChainPanel("NEW");
    const promotion = await createTestPromotion({ panelRevisionId: laterPanel.currentRevisionId });
    await expect(submit(promotion.id)).rejects.toThrow("nepokrývá všechny řetězce této revize");
  });

  it("blocks submission when policy is missing, scope is empty, or questionnaire is unconfigured", async () => {
    const noPolicy = await createTestPromotion();
    await expect(submit(noPolicy.id)).rejects.toThrow("není nastaveno schvalovací pravidlo");

    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const noStores = await createTestPromotion({ withStores: false });
    await expect(submit(noStores.id)).rejects.toThrow("alespoň jednu prodejnu");
    const unconfigured = await createTestPromotion({ questionnaire: "AUTO" });
    await expect(submit(unconfigured.id)).rejects.toThrow("výslovně nastavte dotazník");
  });

  it("blocks a route with no eligible approver after excluding the exact revision author", async () => {
    const authoredByAdmin = await createTestPromotion({ author: admin });
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [admin] }]);
    await expect(submitPromotionForApproval(db, requester, authoredByAdmin.id, 1))
      .rejects.toThrow("odlišného od autora revize");
  });

  it("freezes the configured route even when a later policy version changes it", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverB] }]);
    await expect(engine.query(
      "UPDATE approval_requests SET policy_snapshot = '[]'::jsonb WHERE id = $1",
      [submitted.requestId],
    )).rejects.toThrow("frozen policy are immutable");
    await expect(engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 2, 'ANY')`,
      [submitted.requestId, workspace],
    )).rejects.toThrow("before route sealing");
    await expect(engine.query(
      `INSERT INTO approval_request_approvers (request_id, workspace_id, step_no, user_id)
       VALUES ($1, $2, 1, $3)`,
      [submitted.requestId, workspace, approverB],
    )).rejects.toThrow("before route sealing");
    await expect(engine.query(
      "DELETE FROM approval_request_chains WHERE request_id = $1", [submitted.requestId],
    )).rejects.toThrow("immutable");

    const overview = await getPromotionApprovalOverview(db, approverA, promotion.id);
    expect(overview).toMatchObject({
      id: submitted.requestId,
      policyVersionNo: 1,
      steps: [{ approvers: [{ userId: approverA }] }],
      canDecide: true,
    });
    await expect(decideApprovalRequest(db, approverB, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 2 });
  });

  it("does not commit an unsealed or unassigned approval route", async () => {
    const promotion = await createTestPromotion();
    const policy = await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const requestId = crypto.randomUUID();
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)`,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow("must be sealed before commit");
    await engine.query("ROLLBACK");

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)`,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 1, 'ANY')`,
      [requestId, workspace],
    );
    await engine.query(
      `INSERT INTO approval_request_chains (request_id, workspace_id, policy_version_id, chain_id)
       VALUES ($1, $2, $3, $4)`,
      [requestId, workspace, policy?.id, chainId],
    );
    await engine.query("UPDATE approval_requests SET route_sealed = true WHERE id = $1", [requestId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("every approval step must have an assigned approver");
    await engine.query("ROLLBACK");
  });

  it("rejects a sealed request chain scope that differs from the promotion snapshot", async () => {
    const additionalPanel = await createAdditionalChainPanel("SCOPE");
    const combinedPanel = await createStorePanel(db, requester, {
      workspaceId: workspace,
      name: "Smíšený scope",
      storeIds: [storeId, additionalPanel.currentRevision.members[0].storeId],
      acknowledgeUnserviceable: false,
    });
    const promotion = await createTestPromotion({ panelRevisionId: combinedPanel.currentRevisionId });
    const additionalChainId = additionalPanel.currentRevision.members[0].chainId;
    const policy = await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, additionalChainId],
    );
    const requestId = crypto.randomUUID();

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)` ,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 1, 'ANY')`,
      [requestId, workspace],
    );
    await engine.query(
      `INSERT INTO approval_request_chains (request_id, workspace_id, policy_version_id, chain_id)
       VALUES ($1, $2, $3, $4)`,
      [requestId, workspace, policy?.id, chainId],
    );
    await engine.query(
      `INSERT INTO approval_request_approvers (request_id, workspace_id, step_no, user_id)
       VALUES ($1, $2, 1, $3)`,
      [requestId, workspace, approverA],
    );
    await engine.query("UPDATE approval_requests SET route_sealed = true WHERE id = $1", [requestId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("must exactly match the promotion revision stores");
    await engine.query("ROLLBACK");
  });

  it("applies ANY and ALL semantics with stale-version conflicts", async () => {
    const anyPromotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA, approverB] }]);
    const anyRequest = await submit(anyPromotion.id);
    await decideApprovalRequest(db, approverA, anyRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    await expect(decideApprovalRequest(db, approverB, anyRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(getPromotionApprovalOverview(db, requester, anyPromotion.id))
      .resolves.toMatchObject({ status: "APPROVED", version: 2 });

    const allPromotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ALL", approverUserIds: [approverA, approverB] }]);
    const allRequest = await submit(allPromotion.id);
    await expect(decideApprovalRequest(db, approverA, allRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "IN_APPROVAL", version: 2 });
    await expect(decideApprovalRequest(db, approverB, allRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(decideApprovalRequest(db, approverB, allRequest.requestId, {
      expectedVersion: 2, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 3 });
  });

  it("advances sequentially and does not allow a revision author to approve", async () => {
    const promotion = await createTestPromotion({ author: admin });
    await configurePolicy([
      { decisionMode: "ANY", approverUserIds: [admin, approverA] },
      { decisionMode: "ALL", approverUserIds: [approverB] },
    ]);
    const request = await submitPromotionForApproval(db, requester, promotion.id, 1);
    await expect(decideApprovalRequest(db, admin, request.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await decideApprovalRequest(db, approverA, request.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    await expect(getPromotionApprovalOverview(db, approverB, promotion.id))
      .resolves.toMatchObject({ status: "IN_APPROVAL", currentStep: 2, version: 2 });
    await expect(decideApprovalRequest(db, approverB, request.requestId, {
      expectedVersion: 2, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 3 });
  });

  it("returns to a new immutable draft based on the exact submitted revision", async () => {
    const promotion = await createTestPromotion();
    const changed = await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Přesun termínu po dohodě s klientem.",
      title: "Podzimní promoce",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-03",
      endDate: "2026-11-16",
    }));
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submitPromotionForApproval(db, requester, promotion.id, 2);
    expect(submitted.revisionId).toBe(changed.revisionId);
    const before = (await engine.query<{
      title: string;
      snapshot: unknown;
      content_hash: string;
      created_by: string;
    }>(
      "SELECT title, snapshot, content_hash, created_by FROM promotion_revisions WHERE id = $1",
      [submitted.revisionId],
    )).rows[0];

    const decision = await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "RETURN", reason: "Doplňte termín vystavení.",
    });
    expect(decision).toMatchObject({
      status: "RETURNED",
      newDraft: {
        revisionNo: 3,
        revisionOperation: "CHANGE",
        changeReason: "Přesun termínu po dohodě s klientem.\n\nVráceno k doplnění: Doplňte termín vystavení.",
      },
    });
    const after = (await engine.query(
      "SELECT title, snapshot, content_hash, created_by FROM promotion_revisions WHERE id = $1",
      [submitted.revisionId],
    )).rows[0];
    expect(after).toEqual(before);
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "RETURNED", steps: [{ decisions: [{ reason: "Doplňte termín vystavení." }] }] });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: decision.newDraft?.revisionId }] });
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM promotion_revision_stores WHERE promotion_revision_id = $1",
      [decision.newDraft?.revisionId],
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });

  it("rejects without changing the effective draft pointer and requires reasons", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "REJECT",
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "REJECT", reason: "Mimo plánovací období.",
    });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: promotion.revisionId }] });
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "REJECTED" });
  });

  it("hides cross-tenant requests and denies unassigned same-tenant decisions", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await expect(getPromotionApprovalOverview(db, foreignRequester, promotion.id))
      .rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(decideApprovalRequest(db, foreignRequester, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(decideApprovalRequest(db, reader, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
  });

  it("rolls back the decision and request closure if return cannot append its new revision", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await engine.exec(`
      CREATE FUNCTION fail_returned_revision() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected append failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_returned_revision BEFORE INSERT ON promotion_revisions
      FOR EACH ROW EXECUTE FUNCTION fail_returned_revision();
    `);

    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "RETURN", reason: "Opravit zadání.",
    })).rejects.toThrow("injected append failure");
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "IN_APPROVAL", version: 1, steps: [{ decisions: [] }] });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: promotion.revisionId }] });
  });
});

describe("agency membership and exact-revision acceptance", () => {
  it("lets only agency admins assign existing users without adding client workspace membership", async () => {
    await expect(assignAgencyCoordinator(db, agencyCoordinator, {
      email: "agency-unassigned@example.test",
      workspaceSlug: "approval-client-a",
    })).rejects.toBeInstanceOf(AgencyForbiddenError);
    await expect(listAgencyAssignments(db, agencyCoordinator)).rejects.toBeInstanceOf(AgencyForbiddenError);
    await expect(assignAgencyCoordinator(db, agencyAdmin, {
      email: "missing@example.test",
      workspaceSlug: "approval-client-a",
    })).rejects.toBeInstanceOf(AgencyNotFoundError);

    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM memberships WHERE user_id = $1", [agencyCoordinator],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(listAgencyAssignments(db, agencyAdmin)).resolves.toHaveLength(1);
    await expect(listAssignedAgencyAcceptances(db, agencyAdmin)).rejects.toBeInstanceOf(AgencyForbiddenError);
  });

  it("does not assign an ambiguous case-insensitive email to an arbitrary account", async () => {
    const duplicate = await engine.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name)
       VALUES ('AGENCY-COORDINATOR@example.test', 'synthetic', 'Duplicitní účet') RETURNING id`,
    );
    await expect(assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    })).rejects.toBeInstanceOf(AgencyNotFoundError);
    await expect(engine.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agency_workspace_assignments
        WHERE workspace_id = $1 AND coordinator_user_id = ANY($2::uuid[])`,
      [workspace, [agencyCoordinator, duplicate.rows[0].id]],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM agency_memberships WHERE user_id = $1", [duplicate.rows[0].id],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it("does not disclose unassigned or foreign-workspace acceptances", async () => {
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-unassigned@example.test",
      workspaceSlug: "approval-client-b",
    });
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    await approvePromotion(promotion.id);

    await expect(listAssignedAgencyAcceptances(db, agencyCoordinator)).resolves.toHaveLength(1);
    await expect(listAssignedAgencyAcceptances(db, unassignedCoordinator)).resolves.toHaveLength(0);
    await expect(listAssignedAgencyAcceptances(db, requester)).rejects.toBeInstanceOf(AgencyNotFoundError);
  });

  it("requires a received exact approved revision, reasons, coordinator assignment, and current version", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const approved = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await expect(engine.query(
      "UPDATE promotions SET accepted_revision_id = $1 WHERE id = $2",
      [approved.revisionId, promotion.id],
    )).rejects.toThrow("exact approved agency acceptance");

    await expect(decideAgencyAcceptance(db, requester, approved.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    })).rejects.toBeInstanceOf(AgencyNotFoundError);
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "ACCEPTED",
    })).rejects.toBeInstanceOf(AgencyValidationError);
    await expect(engine.query<{ status: string; version: number; eventCount: number }>(
      `SELECT acceptance.status, acceptance.version,
              (SELECT count(*)::int FROM agency_acceptance_events event
                WHERE event.acceptance_id = acceptance.id) AS "eventCount"
         FROM agency_acceptances acceptance WHERE acceptance.id = $1`, [approved.acceptanceId],
    )).resolves.toMatchObject({ rows: [{ status: "NOT_SENT", version: 1, eventCount: 1 }] });
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "NEEDS_INFORMATION",
    })).rejects.toBeInstanceOf(AgencyValidationError);

    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    })).resolves.toMatchObject({ status: "RECEIVED", version: 2 });
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "ACCEPTED",
    })).rejects.toBeInstanceOf(AgencyConflictError);
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 2, status: "NEEDS_INFORMATION", reason: "Chybí potvrzený termín.",
    })).resolves.toMatchObject({ status: "NEEDS_INFORMATION", version: 3 });
    await expect(engine.query<{ acceptedRevisionId: string | null }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: null }] });
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 3, status: "RECEIVED",
    })).resolves.toMatchObject({ status: "RECEIVED", version: 4 });
    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 4, status: "ACCEPTED",
    })).resolves.toMatchObject({ status: "ACCEPTED", version: 5 });
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: approved.revisionId }] });
  });

  it("requires audit events and the exact accepted pointer at commit", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const approved = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });

    await engine.query("BEGIN");
    await engine.query(
      `UPDATE agency_acceptances SET status = 'RECEIVED', version = version + 1
        WHERE id = $1`, [approved.acceptanceId],
    );
    await engine.query(
      `INSERT INTO agency_acceptance_events
         (acceptance_id, workspace_id, version, from_status, to_status, actor_role)
       VALUES ($1, $2, 2, 'NOT_SENT', 'RECEIVED', 'SYSTEM')`,
      [approved.acceptanceId, workspace],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow("assigned coordinator audit event");
    await engine.query("ROLLBACK");

    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    })).resolves.toMatchObject({ status: "RECEIVED", version: 2 });

    await engine.query("BEGIN");
    await engine.query(
      `UPDATE agency_acceptances SET status = 'ACCEPTED', version = version + 1
        WHERE id = $1`, [approved.acceptanceId],
    );
    await engine.query(
      `INSERT INTO agency_acceptance_events
         (acceptance_id, workspace_id, version, from_status, to_status, actor_id, actor_role)
       VALUES ($1, $2, 3, 'RECEIVED', 'ACCEPTED', $3, 'agency_coordinator')`,
      [approved.acceptanceId, workspace, agencyCoordinator],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow("exact promotion revision pointer");
    await engine.query("ROLLBACK");

    await expect(decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    })).resolves.toMatchObject({ status: "ACCEPTED", version: 3 });
  });

  it("rejects a pre-populated accepted revision pointer on promotion insert", async () => {
    await expect(engine.query(
      `INSERT INTO promotions (workspace_id, promotion_code, created_by, accepted_revision_id)
       VALUES ($1, 'FORGED-ACCEPTED', $2, $3)`,
      [workspace, requester, crypto.randomUUID()],
    )).rejects.toThrow("exact approved agency acceptance");
    await expect(engine.query(
      "SELECT id FROM promotions WHERE workspace_id = $1 AND promotion_code = 'FORGED-ACCEPTED'",
      [workspace],
    )).resolves.toMatchObject({ rows: [] });
  });

  it("preserves the previous effective revision through a newer draft and replaces it only after exact acceptance", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const first = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, first.acceptanceId, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, first.acceptanceId, { expectedVersion: 2, status: "ACCEPTED" });

    const draft = await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Aktualizace termínu a zadání.",
      title: "Podzimní promoce - změna",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-03",
      endDate: "2026-11-16",
      questionnaire: { mode: "NONE" },
    }));
    await expect(engine.query<{ currentRevisionId: string; acceptedRevisionId: string }>(
      `SELECT current_revision_id AS "currentRevisionId", accepted_revision_id AS "acceptedRevisionId"
         FROM promotions WHERE id = $1`, [promotion.id],
    )).resolves.toMatchObject({ rows: [{ currentRevisionId: draft.revisionId, acceptedRevisionId: first.revisionId }] });

    const second = await submitPromotionForApproval(db, requester, promotion.id, 2);
    await decideApprovalRequest(db, approverA, second.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const secondAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [second.revisionId],
    );
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: first.revisionId }] });
    await decideAgencyAcceptance(db, agencyCoordinator, secondAcceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, secondAcceptance.rows[0].id, { expectedVersion: 2, status: "ACCEPTED" });
    await expect(engine.query(
      "UPDATE promotions SET accepted_revision_id = $1 WHERE id = $2",
      [second.revisionId, promotion.id],
    )).resolves.toBeDefined();
    await expect(engine.query(
      "UPDATE promotions SET accepted_revision_id = $1 WHERE id = $2",
      [first.revisionId, promotion.id],
    )).rejects.toThrow("cannot move backwards");
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: second.revisionId }] });

    const thirdDraft = await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 2,
      changeReason: "Doplnění nového termínu akce.",
      title: "Třetí revize",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-04",
      endDate: "2026-11-17",
      questionnaire: { mode: "NONE" },
    }));
    const thirdRequest = await submitPromotionForApproval(db, requester, promotion.id, 3);
    await decideApprovalRequest(db, approverA, thirdRequest.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const thirdAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [thirdDraft.revisionId],
    );
    await decideAgencyAcceptance(db, agencyCoordinator, thirdAcceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, thirdAcceptance.rows[0].id, {
      expectedVersion: 2, status: "NEEDS_INFORMATION", reason: "Je třeba upřesnit termín.",
    });
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: second.revisionId }] });
    await expect(appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 3,
      changeReason: "Nová změna během otevřeného agenturního požadavku.",
      title: "Změna při čekající agentuře",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-05",
      endDate: "2026-11-18",
    }))).rejects.toThrow("dokud agentura nedokončí otevřený požadavek");
    await decideAgencyAcceptance(db, agencyCoordinator, thirdAcceptance.rows[0].id, { expectedVersion: 3, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, thirdAcceptance.rows[0].id, {
      expectedVersion: 4, status: "DECLINED", reason: "Zadání nelze realizovat.",
    });
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: second.revisionId }] });
  });

  it("cancels only an effective accepted action and advances acceptance only after agency accepts CANCEL", async () => {
    const promotion = await createTestPromotion();
    const unaccepted = await createTestPromotion({ code: "UNACCEPTED-CANCEL" });
    await expect(createPromotionCancellation(db, requester, unaccepted.id, {
      expectedVersion: 1,
      reason: "Požadavek na zrušení.",
    })).rejects.toBeInstanceOf(PromotionValidationError);
    expect(promotionCancellationInputSchema.safeParse({ expectedVersion: 1, reason: "  " }).success)
      .toBe(false);

    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const first = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, first.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, first.acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    });
    await engine.query("UPDATE stores SET is_active = false WHERE id = $1", [storeId]);
    const alternatePanel = await createAdditionalChainPanel("CAN");
    await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Příprava jiné varianty rozsahu prodejen.",
      title: "Návrh s jiným panelem",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
      panelRevisionId: alternatePanel.currentRevisionId,
    }));
    const exactAccepted = (await engine.query<{ snapshot: unknown; content_hash: string }>(
      "SELECT snapshot, content_hash FROM promotion_revisions WHERE id = $1", [first.revisionId],
    )).rows[0];

    const cancellation = await createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 2,
      reason: "Klient akci ruší kvůli změně obchodního plánu.",
    });
    expect(cancellation).toMatchObject({
      revisionNo: 3,
      revisionOperation: "CANCEL",
      changeReason: "Klient akci ruší kvůli změně obchodního plánu.",
    });
    await expect(engine.query<{ snapshot: unknown; content_hash: string }>(
      "SELECT snapshot, content_hash FROM promotion_revisions WHERE id = $1", [cancellation.revisionId],
    )).resolves.toMatchObject({ rows: [exactAccepted] });
    await expect(engine.query(
      `SELECT store_code, is_active FROM promotion_revision_stores
        WHERE promotion_revision_id = $1`, [cancellation.revisionId],
    )).resolves.toMatchObject({ rows: [{ store_code: "00123", is_active: true }] });
    await expect(engine.query<{ currentRevisionId: string; acceptedRevisionId: string }>(
      `SELECT current_revision_id AS "currentRevisionId", accepted_revision_id AS "acceptedRevisionId"
         FROM promotions WHERE id = $1`, [promotion.id],
    )).resolves.toMatchObject({ rows: [{
      currentRevisionId: cancellation.revisionId,
      acceptedRevisionId: first.revisionId,
    }] });
    await expect(getPromotion(db, requester, promotion.id)).resolves.toMatchObject({
      vsEffective: {
        revisionNo: 1,
        diff: {
          changes: expect.arrayContaining([
            expect.objectContaining({ field: "operation", before: "Vytvoření", after: "Zrušení" }),
            expect.objectContaining({ field: "reason", after: "Klient akci ruší kvůli změně obchodního plánu." }),
          ]),
          stores: { addedCount: 0, removedCount: 0 },
        },
      },
    });
    const forgedClient = await db.connect();
    try {
      await forgedClient.query("BEGIN");
      const forgedRevision = await forgedClient.query<{ id: string }>(
        `INSERT INTO promotion_revisions
           (promotion_id, workspace_id, revision_no, title, product_name, promotion_type,
            start_date, end_date, snapshot, content_hash, created_by, revision_operation,
            change_reason, panel_id, panel_revision_id, store_snapshot_sealed,
            questionnaire_mode, questionnaire_template_id, questionnaire_template_version_id,
            questionnaire_snapshot, questionnaire_schema_version, questionnaire_content_hash)
         SELECT promotion_id, workspace_id, 99, title, product_name, promotion_type,
                start_date, end_date, snapshot, content_hash, $2, 'CANCEL',
                'Podvržená revize zrušení s pozměněným snapshotem.', panel_id,
                panel_revision_id, false, questionnaire_mode, questionnaire_template_id,
                questionnaire_template_version_id, questionnaire_snapshot,
                questionnaire_schema_version, questionnaire_content_hash
           FROM promotion_revisions WHERE id = $1
         RETURNING id`,
        [first.revisionId, requester],
      );
      await forgedClient.query(
        `INSERT INTO promotion_revision_stores
           (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
            source_panel_revision_id, store_id, store_code, chain_id, chain_code,
            name, street, city, is_active, is_serviceable)
         SELECT workspace_id, promotion_id, $1, source_panel_id, source_panel_revision_id,
                store_id, store_code, chain_id, chain_code, name, street, city,
                NOT is_active, is_serviceable
           FROM promotion_revision_stores WHERE promotion_revision_id = $2`,
        [forgedRevision.rows[0].id, first.revisionId],
      );
      await forgedClient.query(
        "UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1",
        [forgedRevision.rows[0].id],
      );
      await expect(forgedClient.query("SET CONSTRAINTS promotion_revisions_sealed_before_commit IMMEDIATE"))
        .rejects.toThrow("CANCEL store snapshot must exactly match the effective accepted revision");
    } finally {
      await forgedClient.query("ROLLBACK");
      forgedClient.release();
    }
    await expect(createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 3,
      reason: "Druhý návrh zrušení nesmí vzniknout.",
    })).rejects.toThrow("Návrh zrušení již čeká");
    await expect(createPromotionCancellation(db, foreignRequester, promotion.id, {
      expectedVersion: 3,
      reason: "Cizí workspace nesmí zrušit.",
    })).rejects.toBeInstanceOf(WorkspaceAccessError);

    const request = await submitPromotionForApproval(db, requester, promotion.id, 3);
    await decideApprovalRequest(db, approverA, request.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    await expect(submitPromotionForApproval(db, requester, promotion.id, 3))
      .rejects.toThrow("Tato revize již byla odeslána");
    await expect(createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 3,
      reason: "Další cancellation během otevřeného workflow.",
    })).rejects.toThrow("jiný požadavek");
    const cancellationAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [cancellation.revisionId],
    );
    const portalItems = await listAssignedAgencyAcceptances(db, agencyCoordinator);
    expect(portalItems.find((item) => item.revisionId === cancellation.revisionId)).toMatchObject({
      revisionOperation: "CANCEL",
      changeReason: "Klient akci ruší kvůli změně obchodního plánu.",
      vsEffective: {
        revisionNo: 1,
        diff: {
          changes: expect.arrayContaining([
            expect.objectContaining({ field: "operation", before: "Vytvoření", after: "Zrušení" }),
            expect.objectContaining({ field: "reason", after: "Klient akci ruší kvůli změně obchodního plánu." }),
          ]),
          stores: { addedCount: 0, removedCount: 0 },
        },
      },
    });
    await decideAgencyAcceptance(db, agencyCoordinator, cancellationAcceptance.rows[0].id, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, cancellationAcceptance.rows[0].id, {
      expectedVersion: 2, status: "DECLINED", reason: "Zrušení nelze zatím provést.",
    });
    await expect(engine.query<{ acceptedRevisionId: string }>(
      `SELECT accepted_revision_id AS "acceptedRevisionId" FROM promotions WHERE id = $1`,
      [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: first.revisionId }] });

    const retry = await createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 3,
      reason: "Klient potvrzuje zrušení po doplnění plánu.",
    });
    expect(retry).toMatchObject({ revisionNo: 4, revisionOperation: "CANCEL" });
    const retryRequest = await submitPromotionForApproval(db, requester, promotion.id, 4);
    await decideApprovalRequest(db, approverA, retryRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    const retryAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [retry.revisionId],
    );
    const retryPortalItem = (await listAssignedAgencyAcceptances(db, agencyCoordinator))
      .find((item) => item.revisionId === retry.revisionId);
    expect(retryPortalItem).toMatchObject({
      revisionOperation: "CANCEL",
      changeReason: "Klient potvrzuje zrušení po doplnění plánu.",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, retryAcceptance.rows[0].id, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await expect(engine.query<{ acceptedRevisionId: string }>(
      `SELECT accepted_revision_id AS "acceptedRevisionId" FROM promotions WHERE id = $1`,
      [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: first.revisionId }] });
    await decideAgencyAcceptance(db, agencyCoordinator, retryAcceptance.rows[0].id, {
      expectedVersion: 2, status: "ACCEPTED",
    });
    await expect(getPromotion(db, requester, promotion.id)).resolves.toMatchObject({
      revisionId: retry.revisionId,
      revisionOperation: "CANCEL",
      acceptedRevisionId: retry.revisionId,
      acceptedRevisionOperation: "CANCEL",
      acceptedChangeReason: "Klient potvrzuje zrušení po doplnění plánu.",
    });
  });

  it("retries a returned CANCEL as a new revision without changing the accepted revision", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const original = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, original.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, original.acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    });

    const cancellation = await createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 1,
      reason: "Klient navrhuje zrušení kvůli změně plánu.",
    });
    const submitted = await submitPromotionForApproval(db, requester, promotion.id, cancellation.revisionNo);
    await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1,
      decision: "RETURN",
      reason: "Doplňte důvod zrušení.",
    });

    const returned = await getPromotion(db, requester, promotion.id);
    expect(returned).toMatchObject({
      revisionNo: 3,
      revisionOperation: "CANCEL",
      acceptedRevisionId: original.revisionId,
      acceptedRevisionOperation: "CREATE",
      vsEffective: {
        revisionNo: 1,
        diff: {
          changes: expect.arrayContaining([
            expect.objectContaining({ field: "operation", before: "Vytvoření", after: "Zrušení" }),
          ]),
          stores: { addedCount: 0, removedCount: 0 },
        },
      },
    });
    expect(returned?.changeReason).toContain("Vráceno k doplnění: Doplňte důvod zrušení.");

    const retry = await createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 3,
      reason: "Nový důvod pro opakovaný návrh zrušení.",
    });
    expect(retry).toMatchObject({
      revisionNo: 4,
      revisionOperation: "CANCEL",
      changeReason: "Nový důvod pro opakovaný návrh zrušení.",
    });
    await expect(engine.query<{ snapshot: unknown; content_hash: string }>(
      "SELECT snapshot, content_hash FROM promotion_revisions WHERE id = $1",
      [retry.revisionId],
    )).resolves.toMatchObject({ rows: [
      (await engine.query<{ snapshot: unknown; content_hash: string }>(
        "SELECT snapshot, content_hash FROM promotion_revisions WHERE id = $1",
        [original.revisionId],
      )).rows[0],
    ] });
    await expect(getPromotion(db, requester, promotion.id)).resolves.toMatchObject({
      revisionId: retry.revisionId,
      acceptedRevisionId: original.revisionId,
      acceptedRevisionOperation: "CREATE",
    });
    await expect(createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 4,
      reason: "Duplicitní neodeslaný návrh musí zůstat blokovaný.",
    })).rejects.toThrow("Návrh zrušení již čeká");
  });

  it("rejects cross-tenant revision pointers and mutation of append-only agency history", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const approved = await approvePromotion(promotion.id);
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await expect(engine.query(
      `INSERT INTO agency_acceptances (workspace_id, promotion_id, revision_id)
       VALUES ($1, $2, $3)`, [foreignWorkspace, promotion.id, approved.revisionId],
    )).rejects.toThrow();
    await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, { expectedVersion: 2, status: "ACCEPTED" });
    const history = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptance_events WHERE acceptance_id = $1 AND version = 2", [approved.acceptanceId],
    );
    await expect(engine.query(
      "UPDATE agency_acceptance_events SET reason = 'rewrite' WHERE id = $1", [history.rows[0].id],
    )).rejects.toThrow("append-only");
  });

  it("does not let a late acceptance of an older revision replace a newer accepted revision", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const older = await approvePromotion(promotion.id);
    await engine.query("BEGIN");
    const newerRevision = await engine.query<{ id: string }>(
      `INSERT INTO promotion_revisions
         (id, promotion_id, workspace_id, revision_no, schema_version, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by,
          revision_operation, change_reason, panel_id, panel_revision_id, store_snapshot_sealed,
          questionnaire_mode, questionnaire_template_id, questionnaire_template_version_id,
          questionnaire_snapshot, questionnaire_schema_version, questionnaire_content_hash)
       SELECT gen_random_uuid(), revision.promotion_id, revision.workspace_id,
              revision.revision_no + 1, revision.schema_version, 'Novější revize',
              revision.product_name, revision.promotion_type, revision.start_date,
              revision.end_date, jsonb_set(revision.snapshot, '{title}', to_jsonb('Novější revize'::text)),
              repeat('b', 64), revision.created_by, 'CHANGE', 'Pozdější souběžný candidate.',
              revision.panel_id, revision.panel_revision_id, false, revision.questionnaire_mode,
              revision.questionnaire_template_id, revision.questionnaire_template_version_id,
              revision.questionnaire_snapshot, revision.questionnaire_schema_version,
              revision.questionnaire_content_hash
         FROM promotion_revisions revision WHERE revision.id = $1
       RETURNING id`,
      [older.revisionId],
    );
    await engine.query(
      `INSERT INTO promotion_revision_stores
         (workspace_id, promotion_id, promotion_revision_id, source_panel_id,
          source_panel_revision_id, store_id, store_code, chain_id, chain_code,
          name, street, city, is_active, is_serviceable)
       SELECT workspace_id, promotion_id, $1, source_panel_id, source_panel_revision_id,
              store_id, store_code, chain_id, chain_code, name, street, city, is_active, is_serviceable
         FROM promotion_revision_stores WHERE promotion_revision_id = $2`,
      [newerRevision.rows[0].id, older.revisionId],
    );
    await engine.query(
      "UPDATE promotion_revisions SET store_snapshot_sealed = true WHERE id = $1",
      [newerRevision.rows[0].id],
    );
    await engine.query(
      "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
      [newerRevision.rows[0].id, promotion.id],
    );
    await engine.query("COMMIT");
    const newerDraft = { revisionId: newerRevision.rows[0].id };
    const newerRequest = await submitPromotionForApproval(db, requester, promotion.id, 2);
    await decideApprovalRequest(db, approverA, newerRequest.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const newerAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [newerDraft.revisionId],
    );
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, newerAcceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, newerAcceptance.rows[0].id, { expectedVersion: 2, status: "ACCEPTED" });
    await decideAgencyAcceptance(db, agencyCoordinator, older.acceptanceId, { expectedVersion: 1, status: "RECEIVED" });
    await expect(decideAgencyAcceptance(db, agencyCoordinator, older.acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    })).rejects.toThrow("Starší revize");
    await expect(engine.query<{ acceptedRevisionId: string }>(
      "SELECT accepted_revision_id AS \"acceptedRevisionId\" FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: newerDraft.revisionId }] });
  });
});

describe("versioned agency XLSX exports", () => {
  async function assignCoordinator() {
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-coordinator@example.test",
      workspaceSlug: "approval-client-a",
    });
  }

  async function acceptRevision(acceptanceId: string) {
    await decideAgencyAcceptance(db, agencyCoordinator, acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await decideAgencyAcceptance(db, agencyCoordinator, acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    });
  }

  async function prepareAcceptedPromotion(
    options: Parameters<typeof createTestPromotion>[0] = {},
    policyChainIds = [chainId],
  ) {
    const promotion = await createTestPromotion(options);
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }], policyChainIds);
    const approved = await approvePromotion(promotion.id);
    await assignCoordinator();
    await acceptRevision(approved.acceptanceId);
    return { promotion, approved };
  }

  it("keeps planning, approval, XLSX handoff and status import usable without SalesApp", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.reject(new Error("SalesApp must not be required")),
    );
    try {
      const { promotion, approved } = await prepareAcceptedPromotion({
        code: "OFFLINE-XLSX-001",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
      });
      const batch = await generateAgencyExport(db, agencyCoordinator, {
        acceptanceId: approved.acceptanceId,
        profileKey: "PROMOPILOT_CANONICAL",
        profileVersion: 1,
      });
      const artifact = await downloadAgencyExport(db, agencyCoordinator, batch.id);
      expect(Buffer.from(artifact.bytes).subarray(0, 2).toString("ascii")).toBe("PK");
      await confirmAgencyExportUpload(db, agencyCoordinator, batch.id, {
        expectedStatus: "DOWNLOADED",
        note: "Ruční potvrzení předání souboru.",
      });
      await expect(getAgencyExportBatch(db, agencyCoordinator, batch.id)).resolves.toMatchObject({
        status: "UPLOAD_CONFIRMED",
        revisionId: approved.revisionId,
      });

      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet("Statusy").addRows([
        ["promotion_code", "chain_code", "store_code", "observed_at", "status", "source_record_id"],
        [promotion.code, "BIL", "00123", "2026-01-12T10:00:00+01:00", "OK", "xlsx-offline-1"],
      ]);
      const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
      const preview = await previewStatusImport(
        db,
        agencyCoordinator,
        workspace,
        bytes,
        { format: "XLSX", worksheet: "Statusy" },
        statusMapping,
      );
      expect(preview.counts).toMatchObject({ total: 1, errors: 0 });
      expect(await statusCommit(preview.id)).toMatchObject({ insertedCount: 1 });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("requires an assigned coordinator and an exact agency-accepted revision, and blocks the unverified profile", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const approved = await approvePromotion(promotion.id);
    await assignCoordinator();

    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportEligibilityError);
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "REFERENCE_PROMOPLAN_UNVERIFIED",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportCapabilityError);
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 2,
    })).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(generateAgencyExport(db, requester, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(generateAgencyExport(db, admin, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(listAgencyExportData(db, admin)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(listAgencyExportData(db, agencyAdmin)).rejects.toBeInstanceOf(ExportForbiddenError);
    await expect(listAgencyExportData(db, unassignedCoordinator)).rejects.toBeInstanceOf(ExportNotFoundError);

    await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 1, status: "RECEIVED",
    });
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportEligibilityError);
    await decideAgencyAcceptance(db, agencyCoordinator, approved.acceptanceId, {
      expectedVersion: 2, status: "ACCEPTED",
    });
    const generated = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    });
    await expect(confirmAgencyExportUpload(db, agencyCoordinator, generated.id, { expectedStatus: "DOWNLOADED" }))
      .rejects.toBeInstanceOf(ExportConflictError);
    const foreignCoordinator = await engine.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, display_name)
       VALUES ('agency-foreign-export@example.test', 'synthetic', 'Cizí koordinátor') RETURNING id`,
    );
    await engine.query(
      "INSERT INTO agency_memberships (user_id, role) VALUES ($1, 'agency_coordinator')",
      [foreignCoordinator.rows[0].id],
    );
    await assignAgencyCoordinator(db, agencyAdmin, {
      email: "agency-foreign-export@example.test",
      workspaceSlug: "approval-client-b",
    });
    await expect(getAgencyExportBatch(db, requester, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(getAgencyExportBatch(db, unassignedCoordinator, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(getAgencyExportBatch(db, foreignCoordinator.rows[0].id, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(getAgencyExportBatch(db, agencyAdmin, generated.id)).rejects.toBeInstanceOf(ExportForbiddenError);
    await expect(downloadAgencyExport(db, unassignedCoordinator, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(downloadAgencyExport(db, admin, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(downloadAgencyExport(db, agencyAdmin, generated.id)).rejects.toBeInstanceOf(ExportForbiddenError);
    await expect(confirmAgencyExportUpload(db, requester, generated.id, { expectedStatus: "DOWNLOADED" }))
      .rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(confirmAgencyExportUpload(db, agencyAdmin, generated.id, { expectedStatus: "DOWNLOADED" }))
      .rejects.toBeInstanceOf(ExportForbiddenError);
    await expect(getAgencyExportBatch(db, agencyCoordinator, generated.id)).resolves.toMatchObject({
      id: generated.id,
      revisionId: approved.revisionId,
      status: "GENERATED",
    });
    await expect(listAgencyExportData(db, agencyCoordinator)).resolves.toMatchObject({
      profiles: expect.arrayContaining([
        expect.objectContaining({ profileKey: "PROMOPILOT_CANONICAL", version: 1, generatable: true }),
        expect.objectContaining({ profileKey: "REFERENCE_PROMOPLAN_UNVERIFIED", verified: false, available: false, generatable: false }),
      ]),
      batches: [expect.objectContaining({ id: generated.id, status: "GENERATED" })],
    });
    await expect(downloadAgencyExport(db, foreignCoordinator.rows[0].id, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(confirmAgencyExportUpload(db, foreignCoordinator.rows[0].id, generated.id, {
      expectedStatus: "DOWNLOADED",
    })).rejects.toBeInstanceOf(ExportNotFoundError);
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id = $1", [agencyCoordinator]);
    await expect(getAgencyExportBatch(db, agencyCoordinator, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(downloadAgencyExport(db, agencyCoordinator, generated.id)).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(confirmAgencyExportUpload(db, agencyCoordinator, generated.id, {
      expectedStatus: "DOWNLOADED",
    })).rejects.toBeInstanceOf(ExportNotFoundError);
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportNotFoundError);
  });

  it("round-trips the exact frozen snapshots as text, preserves strings, and confirms only the batch", async () => {
    const chain = await createChain(db, requester, { workspaceId: workspace, code: "XLS", name: "Řetězec" });
    const store = await createStore(db, requester, storeInputSchema.parse({
      workspaceId: workspace,
      chainId: chain.id,
      storeCode: "000042",
      name: "Prodejna Žižkov",
      street: "Česká 12",
      city: "Říčany",
    }));
    const panel = await createStorePanel(db, requester, {
      workspaceId: workspace, name: "Panel XLSX", storeIds: [store.id], acknowledgeUnserviceable: false,
    });
    const definition = questionnaireDefinitionSchema.parse({
      title: "Kontrola Řetězce \ud83d\ude00",
      questions: [{ id: "40000000-0000-4000-8000-000000000099", type: "text", label: "Řada", required: true }],
    });
    const questionnaire = await createQuestionnaire(db, admin, {
      workspaceId: workspace, key: "export-canonical", name: "Export canonical", definition,
    });
    await publishQuestionnaireVersion(db, admin, questionnaire.versionId, 1);
    const { promotion, approved } = await prepareAcceptedPromotion({
      code: "000PROMO",
      title: '=HYPERLINK("https://invalid.example")',
      productName: "=1+1",
      startDate: "2026-10-28",
      endDate: "2026-11-03",
      questionnaireVersionId: questionnaire.versionId,
      panelRevisionId: panel.currentRevisionId,
    }, [chain.id]);
    await engine.query(
      "UPDATE stores SET is_active = false, is_serviceable = false, store_code = 'CHANGED', name = 'Changed live store' WHERE id = $1",
      [store.id],
    );
    const batch = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    });
    expect(batch).toMatchObject({
      profileKey: "PROMOPILOT_CANONICAL",
      operation: "CREATE",
      status: "GENERATED",
      filename: "promopilot_000PROMO_r1_canonical_v1.xlsx",
    });

    const firstDownload = await downloadAgencyExport(db, agencyCoordinator, batch.id);
    const downloadedAt = (await getAgencyExportBatch(db, agencyCoordinator, batch.id)).downloadedAt;
    const repeatedDownload = await downloadAgencyExport(db, agencyCoordinator, batch.id);
    expect(repeatedDownload.bytes).toEqual(firstDownload.bytes);
    expect(createHash("sha256").update(firstDownload.bytes).digest("hex")).toBe(batch.sha256);
    expect(repeatedDownload.sha256).toBe(firstDownload.sha256);
    expect((await getAgencyExportBatch(db, agencyCoordinator, batch.id)).downloadedAt).toEqual(downloadedAt);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(firstDownload.bytes).buffer);
    const promotionSheet = workbook.getWorksheet("Promotion Revision");
    const storeSheet = workbook.getWorksheet("Store Snapshot");
    expect(promotionSheet).toBeDefined();
    expect(storeSheet).toBeDefined();
    const productCell = promotionSheet!.getCell("H2");
    expect(productCell.value).toBe("=1+1");
    expect(productCell.type).toBe(ExcelJS.ValueType.String);
    expect(productCell.formula).toBeUndefined();
    expect(promotionSheet!.getCell("D2").value).toBe("000PROMO");
    expect(promotionSheet!.getCell("J2").value).toBe("2026-10-28");
    expect(promotionSheet!.getCell("K2").value).toBe("2026-11-03");
    const revisionSnapshot = JSON.parse(String(promotionSheet!.getCell("L2").value)) as Record<string, unknown>;
    expect(revisionSnapshot.productName).toBe("=1+1");
    expect(revisionSnapshot).not.toHaveProperty("stores");
    expect(revisionSnapshot).not.toHaveProperty("created_by");
    expect(workbook.worksheets).toHaveLength(2);
    for (const sheet of workbook.worksheets) {
      sheet.eachRow((row) => row.eachCell((cell) => {
        expect(cell.formula).toBeUndefined();
        expect([ExcelJS.ValueType.String, ExcelJS.ValueType.Boolean]).toContain(cell.type);
      }));
    }
    expect(promotionSheet!.getCell("M2").value).toBe("TEMPLATE");
    expect(promotionSheet!.getCell("N2").value).toBe(questionnaire.versionId);
    expect(JSON.parse(String(promotionSheet!.getCell("Q2").value))).toEqual(definition);
    expect(storeSheet!.getCell("B2").value).toBe(approved.revisionId);
    expect(storeSheet!.getCell("D2").value).toBe("XLS");
    expect(storeSheet!.getCell("F2").value).toBe("000042");
    expect(storeSheet!.getCell("G2").value).toBe("Prodejna Žižkov");
    expect(storeSheet!.getCell("H2").value).toBe("Česká 12");
    expect(storeSheet!.getCell("I2").value).toBe("Říčany");
    expect(storeSheet!.getCell("J2").value).toBe(true);
    expect(storeSheet!.getCell("K2").value).toBe(true);
    await expect(engine.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM export_batch_item_stores
        WHERE batch_id = $1 AND revision_id = $2 AND store_id = $3`,
      [batch.id, approved.revisionId, store.id],
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(engine.query<{ acceptedRevisionId: string; status: string }>(
      `SELECT promotion.accepted_revision_id AS "acceptedRevisionId", acceptance.status
         FROM promotions promotion JOIN agency_acceptances acceptance
           ON acceptance.promotion_id = promotion.id
        WHERE promotion.id = $1 AND acceptance.id = $2`,
      [promotion.id, approved.acceptanceId],
    )).resolves.toMatchObject({ rows: [{ acceptedRevisionId: approved.revisionId, status: "ACCEPTED" }] });

    await expect(confirmAgencyExportUpload(db, agencyCoordinator, batch.id, {
      expectedStatus: "DOWNLOADED",
      note: "Soubor ručně předán k importu.",
      reference: "IMP-2026-42",
    }))
      .resolves.toMatchObject({ status: "UPLOAD_CONFIRMED" });
    await expect(getAgencyExportBatch(db, agencyCoordinator, batch.id)).resolves.toMatchObject({
      status: "UPLOAD_CONFIRMED",
      confirmationNote: "Soubor ručně předán k importu.",
      confirmationReference: "IMP-2026-42",
    });
    await expect(downloadAgencyExport(db, agencyCoordinator, batch.id)).resolves.toMatchObject({
      bytes: firstDownload.bytes,
      sha256: firstDownload.sha256,
    });
    for (const reference of ["IMP-2026-42", "DIFFERENT"]) {
      await expect(confirmAgencyExportUpload(db, agencyCoordinator, batch.id, {
        expectedStatus: "DOWNLOADED", reference,
      })).rejects.toBeInstanceOf(ExportConflictError);
    }
    await expect(engine.query(
      "UPDATE export_batches SET artifact_bytes = ''::bytea WHERE id = $1", [batch.id],
    )).rejects.toThrow("artifact is immutable");
  });

  it("exports only the effective revision and carries CHANGE/CANCEL operation and exact reason", async () => {
    const { promotion, approved: original } = await prepareAcceptedPromotion();
    const originalBatch = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: original.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    });
    const originalArtifact = await downloadAgencyExport(db, agencyCoordinator, originalBatch.id);
    const change = await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({
      expectedVersion: 1,
      changeReason: "Změna termínu a zadání akce.",
      title: "Podzimní promoce změna",
      productName: "Káva 250 g",
      type: "CDU",
      startDate: "2026-11-03",
      endDate: "2026-11-16",
      questionnaire: { mode: "NONE" },
    }));
    const changeRequest = await submitPromotionForApproval(db, requester, promotion.id, 2);
    await decideApprovalRequest(db, approverA, changeRequest.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const changeAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [change.revisionId],
    );
    await decideAgencyAcceptance(db, agencyCoordinator, changeAcceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, changeAcceptance.rows[0].id, { expectedVersion: 2, status: "ACCEPTED" });

    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: original.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportEligibilityError);
    const changeBatch = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: changeAcceptance.rows[0].id,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    });
    const changeArtifact = await downloadAgencyExport(db, agencyCoordinator, changeBatch.id);
    const changeWorkbook = new ExcelJS.Workbook();
    await changeWorkbook.xlsx.load(Uint8Array.from(changeArtifact.bytes).buffer);
    expect(changeWorkbook.getWorksheet("Promotion Revision")!.getCell("E2").value).toBe("CHANGE");
    expect(changeWorkbook.getWorksheet("Promotion Revision")!.getCell("F2").value).toBe("Změna termínu a zadání akce.");

    const cancellation = await createPromotionCancellation(db, requester, promotion.id, {
      expectedVersion: 2,
      reason: "Klient ruší akci po změně plánu.",
    });
    const cancelRequest = await submitPromotionForApproval(db, requester, promotion.id, cancellation.revisionNo);
    await decideApprovalRequest(db, approverA, cancelRequest.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const cancelAcceptance = await engine.query<{ id: string }>(
      "SELECT id FROM agency_acceptances WHERE revision_id = $1", [cancellation.revisionId],
    );
    await decideAgencyAcceptance(db, agencyCoordinator, cancelAcceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, agencyCoordinator, cancelAcceptance.rows[0].id, { expectedVersion: 2, status: "ACCEPTED" });
    const cancelBatch = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: cancelAcceptance.rows[0].id,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    });
    const cancelArtifact = await downloadAgencyExport(db, agencyCoordinator, cancelBatch.id);
    const cancelWorkbook = new ExcelJS.Workbook();
    await cancelWorkbook.xlsx.load(Uint8Array.from(cancelArtifact.bytes).buffer);
    expect(cancelWorkbook.getWorksheet("Promotion Revision")!.getCell("E2").value).toBe("CANCEL");
    expect(cancelWorkbook.getWorksheet("Promotion Revision")!.getCell("F2").value).toBe("Klient ruší akci po změně plánu.");
    await confirmAgencyExportUpload(db, agencyCoordinator, originalBatch.id, {
      expectedStatus: "DOWNLOADED", reference: "Historical upload",
    });
    await expect(downloadAgencyExport(db, agencyCoordinator, originalBatch.id)).resolves.toEqual(originalArtifact);
    expect((await getAgencyExportBatch(db, agencyCoordinator, cancelBatch.id)).status).toBe("DOWNLOADED");
    expect((await getAgencyExportBatch(db, agencyCoordinator, changeBatch.id)).status).toBe("DOWNLOADED");
  });

  it("rolls back the artifact and batch if normalized item insertion fails", async () => {
    const { approved } = await prepareAcceptedPromotion();
    await engine.exec(`
      CREATE FUNCTION fail_export_item_test() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced export item failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_export_item_test
        BEFORE INSERT ON export_batch_items
        FOR EACH ROW EXECUTE FUNCTION fail_export_item_test();
    `);
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId,
      profileKey: "PROMOPILOT_CANONICAL",
      profileVersion: 1,
    })).rejects.toThrow("forced export item failure");
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM export_batches",
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await engine.exec("DROP TRIGGER fail_export_item_test ON export_batch_items; DROP FUNCTION fail_export_item_test();");
  });

  it("fails closed without a batch for oversized UTF-16 questionnaire JSON and invalid XML text", async () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Large but valid questionnaire",
      questions: Array.from({ length: 20 }, () => ({
        id: randomUUID(), type: "text", label: "Question", helpText: "\ud83d\ude00".repeat(1000), required: false,
      })),
    });
    expect(JSON.stringify(definition).length).toBeGreaterThan(32_767);
    const questionnaire = await createQuestionnaire(db, admin, {
      workspaceId: workspace, key: "oversized-export", name: "Oversized", definition,
    });
    await publishQuestionnaireVersion(db, admin, questionnaire.versionId, 1);
    const { approved } = await prepareAcceptedPromotion({ questionnaireVersionId: questionnaire.versionId });
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    })).rejects.toThrow("questionnaire_snapshot_json");
    const invalid = await prepareAcceptedPromotion({ productName: "Invalid\u0001XML" });
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: invalid.approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    })).rejects.toBeInstanceOf(ExportValidationError);
    expect((await engine.query("SELECT id FROM export_batches")).rows).toEqual([]);
    expect((await engine.query("SELECT batch_id FROM export_batch_items")).rows).toEqual([]);
  });

  it("rejects unknown questionnaire metadata rather than leaking or silently losing it", async () => {
    const questionnaire = await createQuestionnaire(db, admin, {
      workspaceId: workspace, key: "private-metadata", name: "Metadata",
      definition: questionnaireDefinitionSchema.parse({
        title: "Questionnaire", questions: [], metadata: { internalNote: "PRIVATE" },
      }),
    });
    await publishQuestionnaireVersion(db, admin, questionnaire.versionId, 1);
    const { approved } = await prepareAcceptedPromotion({ questionnaireVersionId: questionnaire.versionId });
    await expect(generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    })).rejects.toThrow("metadata");
    expect((await engine.query("SELECT id FROM export_batches")).rows).toEqual([]);
  });

  it("enforces the exact revision JSON UTF-16 boundary, store cap and paginated history", async () => {
    const { approved } = await prepareAcceptedPromotion({ productName: "0001234567890123" });
    const input = { acceptanceId: approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1 } as const;
    function withPayload(snapshot: unknown, tooManyStores = false): Database {
      return {
        ...db,
        connect: async () => {
          const client = await db.connect();
          return {
            release: () => client.release(),
            query: async <Row>(text: string, values: readonly unknown[] = []) => {
              const result = await client.query<Row>(text, values);
              if (text.includes('revision.snapshot AS "revisionSnapshot"')) {
                return { rows: result.rows.map((row) => ({ ...row, revisionSnapshot: snapshot }) as Row) };
              }
              if (tooManyStores && text.includes("FROM promotion_revision_stores") && text.includes('chain_id AS "chainId"')) {
                return { rows: Array.from({ length: 10_001 }, () => result.rows[0]) };
              }
              return result;
            },
          };
        },
      };
    }
    const overhead = JSON.stringify({ title: "", panel: null, questionnaire: null }).length;
    const title = "a".repeat(32_767 - overhead);
    const batch = await generateAgencyExport(withPayload({ title, internalNote: "DO NOT EXPORT" }), agencyCoordinator, input);
    const artifact = await downloadAgencyExport(db, agencyCoordinator, batch.id);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(artifact.bytes).buffer);
    const cell = String(workbook.getWorksheet("Promotion Revision")!.getCell("L2").value);
    expect(cell.length).toBe(32_767);
    expect(JSON.parse(cell)).toEqual({ title, panel: null, questionnaire: null });
    expect(workbook.getWorksheet("Promotion Revision")!.getCell("H2").value).toBe("0001234567890123");
    await expect(generateAgencyExport(withPayload({ title: `${title}x` }), agencyCoordinator, input)).rejects.toThrow("revision_snapshot_json");
    await expect(generateAgencyExport(withPayload({}, true), agencyCoordinator, input)).rejects.toThrow("10 000");
    expect((await engine.query("SELECT id FROM export_batches")).rows).toEqual([{ id: batch.id }]);
    const second = await generateAgencyExport(db, agencyCoordinator, input);
    const pageOne = await listAgencyExportData(db, agencyCoordinator, { page: 1, pageSize: 1 });
    const pageTwo = await listAgencyExportData(db, agencyCoordinator, { page: 2, pageSize: 1 });
    expect(pageOne).toMatchObject({ page: 1, hasMore: true });
    expect(pageTwo).toMatchObject({ page: 2, hasMore: false });
    expect(new Set([...pageOne.batches, ...pageTwo.batches].map((item) => item.id))).toEqual(new Set([batch.id, second.id]));
    await expect(listAgencyExportData(db, agencyCoordinator, { pageSize: 1000 })).rejects.toBeInstanceOf(ExportValidationError);
  });

  it("rejects artifact/profile tampering, late children and forged or incomplete SQL batches", async () => {
    const { approved } = await prepareAcceptedPromotion();
    const batch = await generateAgencyExport(db, agencyCoordinator, {
      acceptanceId: approved.acceptanceId, profileKey: "PROMOPILOT_CANONICAL", profileVersion: 1,
    });
    for (const statement of [
      "UPDATE export_batches SET sealed = false WHERE id = $1",
      "UPDATE export_batches SET operation = 'CANCEL' WHERE id = $1",
      "DELETE FROM export_batches WHERE id = $1",
      "UPDATE export_batch_items SET operation = 'CANCEL' WHERE batch_id = $1",
      "DELETE FROM export_batch_items WHERE batch_id = $1",
      "DELETE FROM export_batch_item_stores WHERE batch_id = $1",
      "UPDATE export_batch_item_stores SET store_id = gen_random_uuid() WHERE batch_id = $1",
      "INSERT INTO export_batch_items SELECT * FROM export_batch_items WHERE batch_id = $1",
      "INSERT INTO export_batch_item_stores SELECT * FROM export_batch_item_stores WHERE batch_id = $1",
      "UPDATE export_profile_versions SET version_no = 2 WHERE id = (SELECT profile_version_id FROM export_batches WHERE id = $1)",
      "UPDATE export_profiles SET display_name = 'Tampered' WHERE id = (SELECT profile_id FROM export_profile_versions WHERE id = (SELECT profile_version_id FROM export_batches WHERE id = $1))",
    ]) {
      await expect(engine.query(statement, [batch.id])).rejects.toThrow();
    }
    const clone = `INSERT INTO export_batches
      (workspace_id, promotion_id, revision_id, profile_version_id, operation, requesting_actor_id,
       artifact_filename, artifact_mime_type, artifact_bytes, artifact_sha256, status, downloaded_at)
      SELECT workspace_id, promotion_id, revision_id, profile_version_id, operation, requesting_actor_id,
        artifact_filename, artifact_mime_type, artifact_bytes, artifact_sha256, 'GENERATED', NULL
      FROM export_batches WHERE id = $1 RETURNING id`;
    for (const attempt of ["missing-item", "missing-stores", "wrong-operation", "foreign-tenant", "unassigned", "initial-state", "unverified", "wrong-hash"]) {
      await engine.query("BEGIN");
      try {
        let statement = clone;
        if (attempt === "foreign-tenant") statement = statement.replace("SELECT workspace_id,", `SELECT '${foreignWorkspace}'::uuid,`);
        if (attempt === "unassigned") statement = statement.replace("operation, requesting_actor_id,\n        artifact", `operation, '${unassignedCoordinator}'::uuid,\n        artifact`);
        if (attempt === "initial-state") statement = statement.replace("'GENERATED', NULL", "'DOWNLOADED', now()");
        if (attempt === "wrong-operation") statement = statement.replace("profile_version_id, operation, requesting_actor_id,\n        artifact", "profile_version_id, 'CANCEL', requesting_actor_id,\n        artifact");
        if (attempt === "unverified") statement = statement.replace("revision_id, profile_version_id, operation, requesting_actor_id,\n        artifact", "revision_id, (SELECT version.id FROM export_profile_versions version JOIN export_profiles profile ON profile.id = version.profile_id WHERE profile.profile_key = 'REFERENCE_PROMOPLAN_UNVERIFIED'), operation, requesting_actor_id,\n        artifact");
        if (attempt === "wrong-hash") statement = statement.replace("artifact_bytes, artifact_sha256, 'GENERATED'", "artifact_bytes, repeat('0', 64), 'GENERATED'");
        const expectedError: Record<string, string> = {
          "missing-item": "sealed exact item", "missing-stores": "full frozen stores",
          "wrong-operation": "approved accepted exact operation", "foreign-tenant": "effective accepted revision",
          unassigned: "assigned coordinator", "initial-state": "start GENERATED", unverified: "profile is not supported",
          "wrong-hash": "check constraint",
        };
        await expect((async () => {
          const created = await engine.query<{ id: string }>(statement, [batch.id]);
          if (attempt === "missing-stores") {
            await engine.query(`INSERT INTO export_batch_items
              SELECT $1, workspace_id, promotion_id, revision_id, operation FROM export_batches WHERE id = $1`, [created.rows[0].id]);
          }
          await engine.query("UPDATE export_batches SET sealed = true WHERE id = $1", [created.rows[0].id]);
          await engine.query("COMMIT");
        })()).rejects.toThrow(expectedError[attempt]);
      } finally {
        await engine.query("ROLLBACK");
      }
      expect((await engine.query("SELECT id FROM export_batches")).rows).toEqual([{ id: batch.id }]);
    }
  });
});