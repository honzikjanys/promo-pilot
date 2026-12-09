import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import type { Database, Queryable } from "@/lib/db-types";
import { getRealizationSummary, percentage, realizationMetrics, type RealizationStore } from "@/lib/realization-service";
import { createChain, createStore, storeInputSchema } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import { appendPromotionDraftRevision, createPromotion, promotionInputSchema, promotionRevisionInputSchema } from "@/lib/promotion-service";
import { decideApprovalRequest, setApprovalPolicy, submitPromotionForApproval } from "@/lib/approval-service";
import { assignAgencyCoordinator, decideAgencyAcceptance } from "@/lib/agency-service";
import { createCurrentIssue, isCurrentIssueCandidate, IssueForbidden, IssueNotFound, listIssueCandidates } from "@/lib/issue-service";

const store = (status: RealizationStore["status"], revisionKnown: boolean | null = true): RealizationStore => ({
  storeId: randomUUID(), storeCode: "1", chainCode: "A", name: "Store", status, revisionKnown,
  observedDate: null, conflict: false, metadataAmbiguous: false, sourceSystem: null, reasonCode: null, reasonText: null, evidenceUrl: null,
});

describe("realization metrics", () => {
  it("distinguishes zero denominators, absence, unapproved exceptions and unknown revisions", () => {
    expect(realizationMetrics([])).toMatchObject({ n: 0, c: 0, coverage: null, okOfCovered: null, okOfExpected: null });
    expect(realizationMetrics([store(null), store("UNKNOWN"), store("NOT_APPLICABLE"), store("OK", false)]))
      .toMatchObject({ n: 4, a: 0, d: 4, c: 0, ok: 0, coverage: 0, okOfCovered: null, okOfExpected: 0,
        counts: { absent: 1, UNKNOWN: 1, NOT_APPLICABLE: 1, unverifiedRevision: 1 } });
    expect(realizationMetrics([store("OK"), store("PARTIAL"), store("ISSUE")]))
      .toMatchObject({ c: 3, ok: 1, coverage: 100, okOfCovered: 33.3, okOfExpected: 33.3 });
    expect(realizationMetrics([{ ...store(null), conflict: true }]))
      .toMatchObject({ c: 0, ok: 0, coverage: 0, counts: { conflict: 1, absent: 0 } });
    expect(percentage(2, 3)).toBe(66.7);
    expect(percentage(9999, 10000)).toBe(99.9);
    expect(percentage(10000, 10000)).toBe(100);
    expect(percentage(0, 0)).toBeNull();
  });
});

describe("realization query", () => {
  it("uses the accepted snapshot, membership, date boundaries and correction lineage", async () => {
    const engine = new PGlite();
    const queryable: Queryable = { query: async <Row>(text: string, values: readonly unknown[] = []) => {
      if (!values.length && text.split(";").filter((part) => part.trim()).length > 1) {
        await engine.exec(text); return { rows: [] as Row[] };
      }
      return { rows: (await engine.query<Row>(text, [...values])).rows };
    } };
    const db: Database = { ...queryable, connect: async () => ({ query: queryable.query.bind(queryable), release: () => undefined }) };
    try {
      await applyMigrations(db, fileURLToPath(new URL("../migrations", import.meta.url)));
      const users = (await engine.query<{ id: string }>(`INSERT INTO users (email,password_hash,display_name) VALUES
        ('admin@test.invalid','synthetic','Admin'),('requester@test.invalid','synthetic','Requester'),
        ('approver@test.invalid','synthetic','Approver'),('reader@test.invalid','synthetic','Reader'),
        ('foreign@test.invalid','synthetic','Foreign'),('agency-admin@test.invalid','synthetic','Agency admin'),
        ('agency@test.invalid','synthetic','Agency') RETURNING id`)).rows.map((row) => row.id);
      const [admin, requester, approver, reader, foreign, agencyAdmin, agency] = users;
      const org = (await engine.query<{ id: string }>("INSERT INTO organizations (name) VALUES ('Test') RETURNING id")).rows[0].id;
      const workspace = (await engine.query<{ id: string }>("INSERT INTO client_workspaces (organization_id,name,slug,timezone) VALUES ($1,'Test','realization-test','Pacific/Kiritimati') RETURNING id", [org])).rows[0].id;
      await engine.query("INSERT INTO memberships (user_id,workspace_id,role) VALUES ($1,$5,'client_admin'),($2,$5,'requester'),($3,$5,'approver'),($4,$5,'reader')", [admin, requester, approver, reader, workspace]);
      await engine.query("UPDATE memberships SET scope_mode='WORKSPACE' WHERE workspace_id=$1", [workspace]);
      await engine.query("INSERT INTO agency_memberships (user_id,role) VALUES ($1,'agency_admin'),($2,'agency_coordinator')", [agencyAdmin, agency]);
      const chain = await createChain(db, requester, { workspaceId: workspace, code: "X", name: "Chain" });
      const stores = [];
      for (let i = 0; i < 7; i++) stores.push(await createStore(db, requester, storeInputSchema.parse({ workspaceId: workspace, chainId: chain.id, storeCode: `00${i}`, name: `Store ${i}`, city: "Praha" })));
      const panel = await createStorePanel(db, requester, { workspaceId: workspace, name: "Panel", storeIds: stores.map((s) => s.id), acknowledgeUnserviceable: false });
      const promotion = await createPromotion(db, requester, promotionInputSchema.parse({ workspaceId: workspace, code: "R-001", title: "Test", productName: "Produkt", type: "CDU", startDate: "2020-01-01", endDate: "2090-01-01", panelRevisionId: panel.currentRevisionId, questionnaire: { mode: "NONE" } }));
      expect(await getRealizationSummary(db, reader, promotion.id)).toEqual({ accepted: false });
      expect(await getRealizationSummary(db, foreign, promotion.id)).toBeNull();
      expect(await listIssueCandidates(db, reader, promotion.id)).toEqual({ candidates: [], page: 1, hasMore: false });
      await setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [chain.id], steps: [{ decisionMode: "ANY", approverUserIds: [approver] }] });
      const submitted = await submitPromotionForApproval(db, requester, promotion.id, 1);
      await decideApprovalRequest(db, approver, submitted.requestId, { expectedVersion: 1, decision: "APPROVE" });
      const acceptance = (await engine.query<{ id: string }>("SELECT id FROM agency_acceptances WHERE revision_id = $1", [submitted.revisionId])).rows[0].id;
      await assignAgencyCoordinator(db, agencyAdmin, { workspaceSlug: "realization-test", email: "agency@test.invalid" });
      await decideAgencyAcceptance(db, agency, acceptance, { expectedVersion: 1, status: "RECEIVED" });
      await decideAgencyAcceptance(db, agency, acceptance, { expectedVersion: 2, status: "ACCEPTED" });

      // Real append-only import batches, with deliberately unusual dates to exercise read boundaries.
      async function observation(storeId: string, status: string, day: string, known: boolean, sourceId: string, correctionOf: string | null = null, revision = submitted.revisionId, evidence: string | null = null, precision: "DATE" | "TIMESTAMP" = "DATE", observedAt: string | null = null, sourceSystem = "test", reasonCode: string | null = null, reasonText: string | null = null, promotionId = promotion.id) {
        const batch = randomUUID();
        const id = randomUUID();
        await engine.query("BEGIN");
        await engine.query(`INSERT INTO status_import_batches (id,workspace_id,created_by,source_system,mapping_snapshot,mapping_version,parsing_snapshot,file_sha256,received_at)
          VALUES ($1,$2,$3,$4,'{}',1,'{}',repeat('a',64),now())`, [batch, workspace, agency, sourceSystem]);
        await engine.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')", [batch, workspace]);
        await engine.query("UPDATE status_import_batches SET sealed=true WHERE id=$1", [batch]);
        await engine.query(`INSERT INTO status_observations (id,workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,source_record_id,content_hash,dedup_key,source_status,status,observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at,correction_of,correction_reason,evidence_url,reason_code,reason_text)
          SELECT $1,$2,$3,$4,$5,$6,2,$7,$8,repeat('b',64),$8,$9,$9,$10::timestamptz,$11::date,$12,$11,$13,$14,received_at,$15,$16,$17,$18,$19 FROM status_import_batches WHERE id=$6`,
          [id, workspace, promotionId, revision, storeId, batch, sourceSystem, sourceId, status, observedAt, day, precision, precision === "TIMESTAMP" ? "Z" : null, known, correctionOf, correctionOf ? "Oprava původního záznamu" : null, evidence, reasonCode, reasonText]);
        await engine.query("UPDATE status_import_batches SET status='COMMITTED',version=2,committed_at=now(),committed_by=$2,commit_key=$3 WHERE id=$1", [batch, agency, randomUUID()]);
        await engine.query("COMMIT");
        return id;
      }
      const today = (await engine.query<{ today: string }>("SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Prague')::date::text AS today")).rows[0].today;
      const old = await observation(stores[0].id, "OK", today, true, "corrected");
      const currentIssue = await observation(stores[0].id, "ISSUE", "2020-01-02", true, "corrected", old, submitted.revisionId, "https://example.test/path?secret=hidden");
      await observation(stores[1].id, "UNKNOWN", "2020-01-03", true, "unknown-date", null, submitted.revisionId, "https://example.test/evidence", "DATE", null, "source-date", "REASON-DATE", "Date report reason");
      await observation(stores[1].id, "UNKNOWN", "2020-01-03", true, "unknown-timestamp", null, submitted.revisionId, "https://example.test/evidence-timestamp", "TIMESTAMP", "2020-01-03T10:00:00Z", "source-timestamp", "REASON-TIME", "Timestamp report reason");
      await observation(stores[2].id, "NOT_APPLICABLE", "2020-01-04", true, "na");
      await observation(stores[3].id, "OK", "2020-01-05", false, "unverified");
      await observation(stores[4].id, "OK", "2019-12-31", true, "out");
      await observation(stores[4].id, "OK", "2089-12-31", true, "future");
      await observation(stores[4].id, "OK", "2020-01-06", true, "conflict-date");
      await observation(stores[4].id, "ISSUE", "2020-01-06", true, "conflict-time-issue", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-06T09:00:00Z");
      await observation(stores[4].id, "OK", "2020-01-06", true, "conflict-time-later", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-06T10:00:00Z");
      await observation(stores[4].id, "ISSUE", "2020-01-07", true, "conflict-same-instant-issue", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-07T10:00:00Z");
      await observation(stores[4].id, "PARTIAL", "2020-01-07", true, "conflict-same-instant-partial", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-07T10:00:00Z");
      // Reversing insertion order must not let an arbitrary same-status row
      // mark an uncertain revision as covered.
      await observation(stores[5].id, "OK", "2020-01-08", true, "known-first");
      await observation(stores[5].id, "OK", "2020-01-08", false, "unknown-second");
      await observation(stores[6].id, "OK", "2020-01-08", false, "unknown-first");
      await observation(stores[6].id, "OK", "2020-01-08", true, "known-second");
      const draft = await appendPromotionDraftRevision(db, requester, promotion.id, promotionRevisionInputSchema.parse({ expectedVersion: 1, changeReason: "Změna zadání promoce", title: "Návrh", productName: "Produkt", type: "CDU", startDate: "2020-01-01", endDate: "2090-01-01", questionnaire: { mode: "NONE" } }));
      await observation(stores[4].id, "OK", "2020-01-05", true, "draft", null, draft.revisionId);
      const summary = await getRealizationSummary(db, reader, promotion.id);
      expect(summary).toMatchObject({ accepted: true, revisionId: submitted.revisionId, today, metrics: { n: 7, d: 7, c: 1, ok: 0, coverage: 14.3, okOfCovered: 0, okOfExpected: 0, counts: { ISSUE: 1, UNKNOWN: 1, NOT_APPLICABLE: 1, OK: 3, absent: 0, conflict: 1, unverifiedRevision: 3 } } });
      if (!summary?.accepted) throw new Error("Missing accepted summary");
      expect(summary.stores[0]).toMatchObject({ status: "ISSUE", observedDate: "2020-01-02", evidenceUrl: null });
      expect(summary.stores[1]).toMatchObject({ status: "UNKNOWN", observedDate: "2020-01-03", metadataAmbiguous: true, sourceSystem: null, reasonCode: null, reasonText: null, evidenceUrl: null });
      expect(summary.stores[4]).toMatchObject({ status: null, conflict: true });
      expect(summary.stores[5]).toMatchObject({ status: "OK", revisionKnown: false });
      expect(summary.stores[6]).toMatchObject({ status: "OK", revisionKnown: false });
      expect(await listIssueCandidates(db, reader, promotion.id)).toMatchObject({
        candidates: [{ observationId: currentIssue, storeCode: "000", observedDate: "2020-01-02" }],
      });
      await expect(listIssueCandidates(db, foreign, promotion.id)).rejects.toBeInstanceOf(IssueNotFound);
      expect((await listIssueCandidates(db, agency, promotion.id)).candidates).toHaveLength(1);
      await engine.query("UPDATE memberships SET scope_mode='CHAINS' WHERE user_id=$1 AND workspace_id=$2", [reader, workspace]);
      await expect(listIssueCandidates(db, reader, promotion.id)).rejects.toBeInstanceOf(IssueNotFound);
      await engine.query(`INSERT INTO membership_chain_scopes (membership_id,workspace_id,chain_id)
        SELECT id, workspace_id, $3 FROM memberships WHERE user_id=$1 AND workspace_id=$2`, [reader, workspace, chain.id]);
      expect((await listIssueCandidates(db, reader, promotion.id)).candidates).toHaveLength(1);
      await expect(createCurrentIssue(db, reader, promotion.id, { observationId: currentIssue })).rejects.toBeInstanceOf(IssueForbidden);
      await expect(createCurrentIssue(db, foreign, promotion.id, { observationId: currentIssue })).rejects.toBeInstanceOf(IssueNotFound);
      await engine.query("UPDATE memberships SET scope_mode='WORKSPACE' WHERE user_id=$1 AND workspace_id=$2", [reader, workspace]);
      const fixedDatePrecisionDb: Queryable = { query: async <Row>(text: string, values?: readonly unknown[]) => {
        const fixedText = text.includes("LEFT JOIN LATERAL")
          ? text.replaceAll("CURRENT_TIMESTAMP", "TIMESTAMPTZ '2020-01-06 22:30:00+00'")
          : text;
        return db.query<Row>(fixedText, values);
      } };
      const datePrecisionConflict = await getRealizationSummary(fixedDatePrecisionDb, reader, promotion.id);
      if (!datePrecisionConflict?.accepted) throw new Error("Missing date precision summary");
      expect(datePrecisionConflict.today).toBe("2020-01-06");
      expect(datePrecisionConflict.stores[4]).toMatchObject({ status: null, conflict: true });
      // Pin the database clock to a UTC instant after midnight in Kiritimati but
      // before midnight in Prague, then ensure both the as-of date and filter use Prague.
      await observation(stores[3].id, "OK", "2026-01-01", true, "before-business-midnight");
      await observation(stores[3].id, "ISSUE", "2026-01-02", true, "after-business-midnight");
      const fixedBusinessClockDb: Queryable = { query: async <Row>(text: string, values?: readonly unknown[]) => {
        const fixedText = text.includes("LEFT JOIN LATERAL")
          ? text.replaceAll("CURRENT_TIMESTAMP", "TIMESTAMPTZ '2026-01-01 22:30:00+00'")
          : text;
        return db.query<Row>(fixedText, values);
      } };
      const timezoneBoundary = await getRealizationSummary(fixedBusinessClockDb, reader, promotion.id);
      expect(timezoneBoundary).toMatchObject({ accepted: true, today: "2026-01-01" });
      if (!timezoneBoundary?.accepted) throw new Error("Missing timezone boundary summary");
      expect(timezoneBoundary.stores[3]).toMatchObject({ status: "OK", observedDate: "2026-01-01" });
      const emptySnapshotDb: Queryable = { query: async <Row>(text: string, values?: readonly unknown[]) => {
        if (text.includes("LEFT JOIN LATERAL")) {
          const result = await db.query<Record<string, unknown>>(text.replace("s.promotion_revision_id = r.id", "s.promotion_revision_id = r.id AND false"), values);
          return { rows: result.rows as Row[] };
        }
        return db.query<Row>(text, values);
      } };
      expect(await getRealizationSummary(emptySnapshotDb, reader, promotion.id)).toMatchObject({
        accepted: true, stores: [], metrics: { n: 0, d: 0, c: 0, coverage: null, okOfCovered: null, okOfExpected: null },
      });
      const newer = await observation(stores[0].id, "ISSUE", "2020-01-09", true, "newer-issue");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000").map((row) => row.observationId)).toEqual([newer]);
      await expect(createCurrentIssue(db, requester, promotion.id, { observationId: currentIssue })).rejects.toBeInstanceOf(IssueNotFound);
      const created = await createCurrentIssue(db, requester, promotion.id, { observationId: newer });
      expect(created.observationId).toBe(newer);
      await observation(stores[0].id, "OK", "2020-01-09", true, "same-day-conflict");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000")).toEqual([]);
      const unknownIssue = await observation(stores[0].id, "ISSUE", "2020-01-10", false, "unknown-issue");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000")).toEqual([]);
      await expect(createCurrentIssue(db, requester, promotion.id, { observationId: unknownIssue })).rejects.toBeInstanceOf(IssueNotFound);
      await observation(stores[0].id, "ISSUE", "2020-01-11", true, "ambiguous-1");
      await observation(stores[0].id, "ISSUE", "2020-01-11", true, "ambiguous-2");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000")).toEqual([]);
      await observation(stores[0].id, "OK", "2020-01-12", true, "timed-earlier", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-12T09:00:00Z");
      const timed = await observation(stores[0].id, "ISSUE", "2020-01-12", true, "timed-later", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-12T10:00:00Z");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000").map((row) => row.observationId)).toEqual([timed]);
      await observation(stores[0].id, "ISSUE", "2020-01-12", true, "timed-tie", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-12T10:00:00Z");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000")).toEqual([]);
      await observation(stores[0].id, "ISSUE", "2020-01-13", true, "mixed-date");
      await observation(stores[0].id, "ISSUE", "2020-01-13", true, "mixed-time", null, submitted.revisionId, null, "TIMESTAMP", "2020-01-13T10:00:00Z");
      expect((await listIssueCandidates(db, requester, promotion.id)).candidates.filter((row) => row.storeCode === "000")).toEqual([]);
      const second = await submitPromotionForApproval(db, requester, promotion.id, 2);
      await decideApprovalRequest(db, approver, second.requestId, { expectedVersion: 1, decision: "APPROVE" });
      const secondAcceptance = (await engine.query<{ id: string }>("SELECT id FROM agency_acceptances WHERE revision_id=$1", [second.revisionId])).rows[0].id;
      await decideAgencyAcceptance(db, agency, secondAcceptance, { expectedVersion: 1, status: "RECEIVED" });
      await decideAgencyAcceptance(db, agency, secondAcceptance, { expectedVersion: 2, status: "ACCEPTED" });
      expect(await getRealizationSummary(db, reader, promotion.id)).toMatchObject({
        accepted: true, revisionId: second.revisionId,
        metrics: { n: 7, c: 1, ok: 1, coverage: 14.3, okOfCovered: 100, okOfExpected: 14.3,
          counts: { OK: 1, ISSUE: 0, UNKNOWN: 0, NOT_APPLICABLE: 0, absent: 6 } },
      });
      await engine.query("DELETE FROM memberships WHERE user_id=$1 AND workspace_id=$2", [reader, workspace]);
      expect(await getRealizationSummary(db, reader, promotion.id)).toBeNull();

      // P2 regression: all valid rows remain reachable beyond the 200-row page,
      // and direct creation does not depend on fetching the page containing it.
      const manyStores: Awaited<ReturnType<typeof createStore>>[] = [];
      for (let i = 0; i < 205; i++) manyStores.push(await createStore(db, requester,
        storeInputSchema.parse({ workspaceId: workspace, chainId: chain.id, storeCode: `P${String(i).padStart(3, "0")}`, name: `Paged store ${i}`, city: "Praha" })));
      const manyPanel = await createStorePanel(db, requester, {
        workspaceId: workspace, name: "Pagination regression", storeIds: manyStores.map((s) => s.id), acknowledgeUnserviceable: false,
      });
      const manyPromotion = await createPromotion(db, requester, promotionInputSchema.parse({
        workspaceId: workspace, code: "PAGED-205", title: "Paged candidates", productName: "Synthetic", type: "CDU",
        startDate: "2020-01-01", endDate: "2090-01-01", panelRevisionId: manyPanel.currentRevisionId, questionnaire: { mode: "NONE" },
      }));
      const manySubmitted = await submitPromotionForApproval(db, requester, manyPromotion.id, 1);
      await decideApprovalRequest(db, approver, manySubmitted.requestId, { expectedVersion: 1, decision: "APPROVE" });
      const manyAcceptance = (await engine.query<{ id: string }>("SELECT id FROM agency_acceptances WHERE revision_id=$1", [manySubmitted.revisionId])).rows[0].id;
      await decideAgencyAcceptance(db, agency, manyAcceptance, { expectedVersion: 1, status: "RECEIVED" });
      await decideAgencyAcceptance(db, agency, manyAcceptance, { expectedVersion: 2, status: "ACCEPTED" });
      const manyObservation = (i: number, status: string, key: string, correction: string | null = null) =>
        observation(manyStores[i].id, status, "2020-01-02", true, key, correction, manySubmitted.revisionId,
          null, "DATE", null, "test", null, null, manyPromotion.id);
      const ids = [];
      for (let i = 0; i < manyStores.length; i++) ids.push(await manyObservation(i, "ISSUE", `paged-${i}`));
      const firstPage = await listIssueCandidates(db, requester, manyPromotion.id);
      expect(firstPage).toMatchObject({ page: 1, hasMore: true });
      expect(firstPage.candidates.map((row) => row.observationId)).toEqual(ids.slice(0, 200));
      const lastPage = await listIssueCandidates(db, requester, manyPromotion.id, 2);
      expect(lastPage).toMatchObject({ page: 2, hasMore: false });
      expect(lastPage.candidates.map((row) => row.observationId)).toEqual(ids.slice(200));
      expect(await listIssueCandidates(db, requester, manyPromotion.id, 3)).toEqual({ candidates: [], page: 3, hasMore: false });
      await expect(listIssueCandidates(db, requester, manyPromotion.id, 0)).rejects.toThrow("Neplatná stránka");
      await expect(listIssueCandidates(db, foreign, manyPromotion.id, 2)).rejects.toBeInstanceOf(IssueNotFound);
      await expect(isCurrentIssueCandidate(db, foreign, manyPromotion.id, ids[204])).rejects.toBeInstanceOf(IssueNotFound);
      await engine.query("INSERT INTO memberships(user_id,workspace_id,role,scope_mode) VALUES($1,$2,'reader','CHAINS')", [reader, workspace]);
      await expect(listIssueCandidates(db, reader, manyPromotion.id, 2)).rejects.toBeInstanceOf(IssueNotFound);
      await engine.query(`INSERT INTO membership_chain_scopes(membership_id,workspace_id,chain_id)
        SELECT id,workspace_id,$3 FROM memberships WHERE user_id=$1 AND workspace_id=$2`, [reader, workspace, chain.id]);
      expect((await listIssueCandidates(db, reader, manyPromotion.id, 2)).candidates).toHaveLength(5);
      expect(await isCurrentIssueCandidate(db, requester, manyPromotion.id, ids[204])).toBe(true);
      expect(await createCurrentIssue(db, requester, manyPromotion.id, { observationId: ids[204] })).toMatchObject({ observationId: ids[204] });
      expect(await isCurrentIssueCandidate(db, requester, manyPromotion.id, ids[204])).toBe(false);
      await expect(createCurrentIssue(db, requester, manyPromotion.id, { observationId: ids[204] })).rejects.toBeInstanceOf(IssueNotFound);
      expect((await listIssueCandidates(db, requester, manyPromotion.id)).candidates.map((row) => row.observationId)).toEqual(ids.slice(0, 200));
      expect(await listIssueCandidates(db, requester, manyPromotion.id, 2)).toMatchObject({
        page: 2, hasMore: false, candidates: ids.slice(200, 204).map((observationId) => ({ observationId })),
      });
      // Removing an already-linked row on page one must pull the next valid
      // row into that page, rather than filtering after LIMIT/OFFSET.
      await createCurrentIssue(db, requester, manyPromotion.id, { observationId: ids[0] });
      expect(await listIssueCandidates(db, requester, manyPromotion.id)).toMatchObject({
        page: 1, hasMore: true, candidates: ids.slice(1, 201).map((observationId) => ({ observationId })),
      });
      expect(await listIssueCandidates(db, requester, manyPromotion.id, 2)).toMatchObject({
        page: 2, hasMore: false, candidates: ids.slice(201, 204).map((observationId) => ({ observationId })),
      });
      await manyObservation(203, "ISSUE", "ambiguous-late");
      expect(await isCurrentIssueCandidate(db, requester, manyPromotion.id, ids[203])).toBe(false);
      await manyObservation(202, "OK", "conflicting-late");
      expect(await isCurrentIssueCandidate(db, requester, manyPromotion.id, ids[202])).toBe(false);
      await manyObservation(201, "OK", "paged-201", ids[201]);
      expect(await isCurrentIssueCandidate(db, requester, manyPromotion.id, ids[201])).toBe(false);
      await expect(createCurrentIssue(db, requester, manyPromotion.id, { observationId: ids[201] })).rejects.toBeInstanceOf(IssueNotFound);
      expect(await listIssueCandidates(db, requester, manyPromotion.id)).toMatchObject({
        page: 1, hasMore: false, candidates: ids.slice(1, 201).map((observationId) => ({ observationId })),
      });
      expect(await listIssueCandidates(db, requester, manyPromotion.id, 2)).toEqual({ candidates: [], page: 2, hasMore: false });
    } finally { await engine.close(); }
  }, 120_000);
});
