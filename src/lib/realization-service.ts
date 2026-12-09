import type { Queryable } from "@/lib/db-types";
import { getPromotion } from "@/lib/promotion-service";
import { BUSINESS_TIME_ZONE, safeImportEvidenceUrl, type CanonicalStatus } from "@/lib/status-import-contract";

type Row = {
  revisionId: string | null; revisionNo: number | null; today: string;
  storeId: string | null; storeCode: string | null; chainCode: string | null; name: string | null;
  status: CanonicalStatus | null; revisionKnown: boolean | null; observedDate: string | null; conflict: boolean | null;
  metadataAmbiguous: boolean | null;
  sourceSystem: string | null; reasonCode: string | null; reasonText: string | null; evidenceUrl: string | null;
};

export type RealizationStore = Omit<Row, "revisionId" | "revisionNo" | "today" | "storeId" | "storeCode" | "chainCode" | "name"> & {
  storeId: string; storeCode: string; chainCode: string; name: string;
};

export function realizationMetrics(stores: RealizationStore[]) {
  const counts = { OK: 0, PARTIAL: 0, ISSUE: 0, UNKNOWN: 0, NOT_APPLICABLE: 0, absent: 0, conflict: 0, unverifiedRevision: 0 };
  let c = 0;
  let ok = 0;
  for (const store of stores) {
    if (store.conflict) { counts.conflict++; continue; }
    if (store.status === null) { counts.absent++; continue; }
    counts[store.status]++;
    if (!store.revisionKnown) counts.unverifiedRevision++;
    if (store.revisionKnown && (store.status === "OK" || store.status === "PARTIAL" || store.status === "ISSUE")) {
      c++;
      if (store.status === "OK") ok++;
    }
  }
  const n = stores.length;
  return { n, a: 0, d: n, c, ok, counts, coverage: percentage(c, n), okOfCovered: percentage(ok, c), okOfExpected: percentage(ok, n) };
}

export function percentage(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  const rounded = Math.round((numerator / denominator) * 1000) / 10;
  // Do not display a rounded 100 % for an incomplete population.
  return numerator < denominator ? Math.min(99.9, rounded) : rounded;
}

export async function getRealizationSummary(db: Queryable, userId: string, promotionId: string) {
  // Use the same object-scope check as the detail page; repeat membership in the
  // statement below so a revoked membership or changed accepted pointer cannot leak data.
  if (!await getPromotion(db, userId, promotionId)) return null;
  const result = await db.query<Row>(`
    SELECT r.id AS "revisionId", r.revision_no AS "revisionNo",
      (CURRENT_TIMESTAMP AT TIME ZONE $3)::date::text AS today,
      s.store_id AS "storeId", s.store_code AS "storeCode", s.chain_code AS "chainCode", s.name,
      o.status, o.conflict, o.revision_known AS "revisionKnown", o.metadata_ambiguous AS "metadataAmbiguous",
      o.observed_date::text AS "observedDate",
      o.source_system AS "sourceSystem", o.reason_code AS "reasonCode", o.reason_text AS "reasonText",
      o.evidence_url AS "evidenceUrl"
    FROM promotions p
    JOIN memberships m ON m.workspace_id = p.workspace_id AND m.user_id = $1
    JOIN client_workspaces w ON w.id = p.workspace_id
    LEFT JOIN promotion_revisions r ON r.id = p.accepted_revision_id AND r.promotion_id = p.id AND r.workspace_id = p.workspace_id
    LEFT JOIN promotion_revision_stores s ON s.workspace_id = p.workspace_id AND s.promotion_id = p.id AND s.promotion_revision_id = r.id
    LEFT JOIN LATERAL (
      WITH eligible AS (
        SELECT observation.* FROM status_observations observation
        WHERE observation.workspace_id = p.workspace_id AND observation.promotion_id = p.id
          AND observation.revision_id = r.id AND observation.store_id = s.store_id
          AND observation.observed_date BETWEEN r.start_date AND r.end_date
          AND observation.observed_date <= (CURRENT_TIMESTAMP AT TIME ZONE $3)::date
          AND NOT EXISTS (SELECT 1 FROM status_observations successor WHERE successor.correction_of = observation.id)
      ), latest_day AS (
        SELECT max(observed_date) AS observed_date FROM eligible
      ), candidates AS (
        SELECT observation.* FROM eligible observation CROSS JOIN latest_day
        WHERE observation.observed_date = latest_day.observed_date
          AND (observation.time_precision = 'DATE'
            OR EXISTS (SELECT 1 FROM eligible date_precision
              WHERE date_precision.observed_date = latest_day.observed_date AND date_precision.time_precision = 'DATE')
            OR observation.observed_at = (
              SELECT max(timed.observed_at) FROM eligible timed
              WHERE timed.observed_date = latest_day.observed_date AND timed.time_precision = 'TIMESTAMP'
            ))
      ), winner AS (
        SELECT * FROM candidates
        ORDER BY (time_precision = 'TIMESTAMP') DESC, observed_at DESC NULLS LAST
        LIMIT 1
      ), state AS (
        SELECT count(DISTINCT status) > 1 AS conflict, bool_and(revision_known) AS revision_known,
          count(*) > 1 AS metadata_ambiguous
        FROM candidates
      )
      SELECT CASE WHEN state.conflict THEN NULL ELSE winner.status END AS status,
          state.conflict, state.revision_known AS revision_known, state.metadata_ambiguous,
          winner.observed_date,
          CASE WHEN state.metadata_ambiguous THEN NULL ELSE winner.source_system END AS source_system,
          CASE WHEN state.metadata_ambiguous THEN NULL ELSE winner.reason_code END AS reason_code,
          CASE WHEN state.metadata_ambiguous THEN NULL ELSE winner.reason_text END AS reason_text,
          CASE WHEN state.metadata_ambiguous THEN NULL ELSE winner.evidence_url END AS evidence_url
      FROM winner CROSS JOIN state
    ) o ON true
    WHERE p.id = $2
    ORDER BY s.chain_code, s.store_code, s.store_id`, [userId, promotionId, BUSINESS_TIME_ZONE]);
  const first = result.rows[0];
  if (!first) return null;
  if (!first.revisionId) return { accepted: false as const };
  const stores: RealizationStore[] = result.rows.flatMap((row) => row.storeId && row.storeCode && row.chainCode && row.name ? [{
    storeId: row.storeId, storeCode: row.storeCode, chainCode: row.chainCode, name: row.name,
    status: row.status, revisionKnown: row.revisionKnown, observedDate: row.observedDate, conflict: row.conflict ?? false,
    metadataAmbiguous: row.metadataAmbiguous ?? false,
    sourceSystem: row.sourceSystem, reasonCode: row.reasonCode, reasonText: row.reasonText,
    evidenceUrl: safeImportEvidenceUrl(row.evidenceUrl),
  }] : []);
  return { accepted: true as const, revisionId: first.revisionId, revisionNo: first.revisionNo!, today: first.today, stores, metrics: realizationMetrics(stores) };
}
