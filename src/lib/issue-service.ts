import { z } from "zod";
import type { Database, Queryable, TransactionClient } from "@/lib/db-types";
import { BUSINESS_TIME_ZONE } from "@/lib/status-import-contract";

export class IssueForbidden extends Error {}
export class IssueNotFound extends Error {}
export class IssueConflict extends Error {}
export class IssueInputError extends Error {}

const uuid = z.uuid();
const reasonInput = z.object({
  catalogVersionId: uuid,
  codes: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,79}$/)).min(1).max(8),
}).strict().refine((value) => new Set(value.codes).size === value.codes.length, "Důvod je uveden vícekrát.");
const createIssueInput = z.object({ observationId: uuid }).strict();
const commandInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transition"), status: z.enum(["IN_PROGRESS", "RESOLVED", "VERIFIED"]), visibility: z.literal("CLIENT").optional() }).strict(),
  z.object({ type: z.literal("assignment"), assignedTo: uuid.nullable() }).strict(),
  z.object({ type: z.literal("due_date"), dueAt: z.iso.datetime({ offset: true }).nullable() }).strict(),
  z.object({ type: z.literal("action_taken"), text: z.string().trim().min(10).max(2000), visibility: z.enum(["CLIENT", "AGENCY_INTERNAL"]).default("CLIENT") }).strict(),
  z.object({ type: z.literal("proposed_solution"), text: z.string().trim().min(10).max(2000), visibility: z.enum(["CLIENT", "AGENCY_INTERNAL"]).default("CLIENT") }).strict(),
  z.object({ type: z.literal("cause_confirmation"), text: z.string().trim().min(10).max(2000), visibility: z.enum(["CLIENT", "AGENCY_INTERNAL"]).default("CLIENT") }).strict(),
  z.object({ type: z.literal("comment"), text: z.string().trim().min(10).max(2000), visibility: z.enum(["CLIENT", "AGENCY_INTERNAL"]).default("CLIENT") }).strict(),
]);

type IssueStatus = "OPEN" | "IN_PROGRESS" | "RESOLVED" | "VERIFIED";
type CanonicalStatus = "OK" | "PARTIAL" | "ISSUE" | "UNKNOWN" | "NOT_APPLICABLE";
type IssueAccess = {
  issueId: string;
  observationId: string;
  workspaceId: string;
  promotionId: string;
  revisionId: string;
  storeId: string;
  status: IssueStatus;
  version: number;
  clientVersion: number;
  createdBy: string;
  assignedTo: string | null;
  observedAt: Date | null;
  observedDate: string;
  timePrecision: "DATE" | "TIMESTAMP";
  dueAt: Date | null;
  resolvedAt: Date | null;
  verifiedAt: Date | null;
  createdAt: Date;
  actorKind: "CLIENT" | "AGENCY";
};
type AuthorizedObservation = {
  observationId: string;
  workspaceId: string;
  promotionId: string;
  revisionId: string;
  storeId: string;
  status: CanonicalStatus;
  createdBy: string;
  assignedTo: string | null;
  observedAt: Date | null;
  observedDate: string;
  timePrecision: "DATE" | "TIMESTAMP";
  dueAt: Date | null;
  resolvedAt: Date | null;
  verifiedAt: Date | null;
  createdAt: Date;
  actorKind: "CLIENT" | "AGENCY";
};

const authorizedPromotion = `(
  EXISTS (
    SELECT 1 FROM agency_workspace_assignments assignment
      JOIN agency_memberships agency ON agency.user_id = assignment.coordinator_user_id
       AND agency.role = 'agency_coordinator'
     WHERE assignment.workspace_id = promotion.workspace_id
       AND assignment.coordinator_user_id = $1 AND assignment.coordinator_role = 'agency_coordinator'
  ) OR EXISTS (
    SELECT 1 FROM memberships member
     WHERE member.workspace_id = promotion.workspace_id AND member.user_id = $1
       AND (
         member.scope_mode = 'WORKSPACE' OR (
           member.scope_mode = 'CHAINS'
           AND EXISTS (SELECT 1 FROM promotion_revision_stores scope_store
                        WHERE scope_store.workspace_id = promotion.workspace_id
                          AND scope_store.promotion_revision_id = revision.id)
           AND NOT EXISTS (
             SELECT 1 FROM promotion_revision_stores scope_store
              WHERE scope_store.workspace_id = promotion.workspace_id
                AND scope_store.promotion_revision_id = revision.id
                AND NOT EXISTS (
                  SELECT 1 FROM membership_chain_scopes chain_scope
                   WHERE chain_scope.membership_id = member.id
                     AND chain_scope.workspace_id = promotion.workspace_id
                     AND chain_scope.chain_id = scope_store.chain_id
                )
           )
         )
       )
  )
)`;

/** Candidate IDs and their authorization are evaluated in the same DB snapshot. */
async function queryIssueCandidates(
  db: Queryable, userId: string, promotionId: string,
  selection: { page: number } | { observationId: string },
) {
  assertUuid(promotionId);
  const target = "observationId" in selection;
  const result = await db.query<{
    observationId: string | null; storeCode: string | null; chainCode: string | null; name: string | null;
    observedDate: string | null; reasonCode: string | null; reasonText: string | null;
  }>(`
    WITH visible AS (
      SELECT promotion.id
        FROM promotions promotion
        LEFT JOIN promotion_revisions revision ON revision.id = promotion.accepted_revision_id
         AND revision.promotion_id = promotion.id AND revision.workspace_id = promotion.workspace_id
       WHERE promotion.id = $2 AND ${authorizedPromotion}
    ), candidates AS (
    SELECT winner.id AS "observationId", store.store_code AS "storeCode",
           store.chain_code AS "chainCode", store.name,
           winner.observed_date::text AS "observedDate",
           winner.reason_code AS "reasonCode", winner.reason_text AS "reasonText"
      FROM promotions promotion
      JOIN promotion_revisions revision ON revision.id = promotion.accepted_revision_id
       AND revision.promotion_id = promotion.id AND revision.workspace_id = promotion.workspace_id
       AND revision.revision_operation <> 'CANCEL'
      JOIN promotion_revision_stores store ON store.workspace_id = promotion.workspace_id
       AND store.promotion_id = promotion.id AND store.promotion_revision_id = revision.id
       ${target ? `AND EXISTS (SELECT 1 FROM status_observations target
         WHERE target.id = $4 AND target.workspace_id = promotion.workspace_id
           AND target.promotion_id = promotion.id AND target.revision_id = revision.id
           AND target.store_id = store.store_id)` : ""}
      JOIN LATERAL (
        WITH eligible AS (
          SELECT observation.* FROM status_observations observation
           WHERE observation.workspace_id = promotion.workspace_id
             AND observation.promotion_id = promotion.id AND observation.revision_id = revision.id
             AND observation.store_id = store.store_id
             AND observation.observed_date BETWEEN revision.start_date AND revision.end_date
             AND observation.observed_date <= (CURRENT_TIMESTAMP AT TIME ZONE $3)::date
             AND NOT EXISTS (SELECT 1 FROM status_observations successor WHERE successor.correction_of = observation.id)
        ), latest_day AS (SELECT max(observed_date) AS day FROM eligible),
        candidates AS (
          SELECT observation.* FROM eligible observation CROSS JOIN latest_day
           WHERE observation.observed_date = latest_day.day
             AND (observation.time_precision = 'DATE'
               OR EXISTS (SELECT 1 FROM eligible d WHERE d.observed_date = latest_day.day AND d.time_precision = 'DATE')
               OR observation.observed_at = (SELECT max(t.observed_at) FROM eligible t
                 WHERE t.observed_date = latest_day.day AND t.time_precision = 'TIMESTAMP'))
        )
        SELECT candidate.* FROM candidates candidate
         WHERE candidate.status = 'ISSUE' AND candidate.revision_known
           AND (SELECT count(*) FROM candidates) = 1
      ) winner ON true
     WHERE promotion.id = $2 AND ${authorizedPromotion}
       ${target ? "AND winner.id = $4" : ""}
       AND NOT EXISTS (
         SELECT 1 FROM issues existing
          WHERE existing.observation_id = winner.id
            AND existing.workspace_id = promotion.workspace_id
            AND existing.promotion_id = promotion.id
       )
     ORDER BY store.chain_code, store.store_code, store.store_id
     ${target ? "LIMIT 1" : "LIMIT 201 OFFSET $4"}
    )
    SELECT NULL::uuid AS "observationId", NULL::text AS "storeCode", NULL::text AS "chainCode",
           NULL::text AS name, NULL::text AS "observedDate", NULL::text AS "reasonCode", NULL::text AS "reasonText"
      FROM visible
    UNION ALL SELECT * FROM candidates
    ORDER BY "chainCode", "storeCode", "observationId"`, [
    userId, promotionId, BUSINESS_TIME_ZONE,
    target ? selection.observationId : (selection.page - 1) * 200,
  ]);
  if (!result.rows.some((row) => row.observationId === null)) throw new IssueNotFound();
  const candidates = result.rows.filter((row): row is {
    observationId: string; storeCode: string; chainCode: string; name: string;
    observedDate: string; reasonCode: string | null; reasonText: string | null;
  } => row.observationId !== null);
  return candidates;
}

export async function listIssueCandidates(db: Queryable, userId: string, promotionId: string, page = 1) {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * 200)) {
    throw new IssueInputError("Neplatná stránka kandidátů.");
  }
  const candidates = await queryIssueCandidates(db, userId, promotionId, { page });
  return { candidates: candidates.slice(0, 200), page, hasMore: candidates.length > 200 };
}

/** Restrict the store, never the competing observations used for attribution. */
export async function isCurrentIssueCandidate(
  db: Queryable, userId: string, promotionId: string, observationId: string,
) {
  assertUuid(observationId);
  return (await queryIssueCandidates(db, userId, promotionId, { observationId })).length === 1;
}

async function lockActorScope(
  db: Queryable, userId: string, actorKind: "CLIENT" | "AGENCY", workspaceId: string, revisionId: string,
) {
  const result = actorKind === "AGENCY"
    ? await db.query(
      `SELECT assignment.id
         FROM agency_workspace_assignments assignment
         JOIN agency_memberships membership
           ON membership.user_id = assignment.coordinator_user_id
          AND membership.role = 'agency_coordinator'
        WHERE assignment.workspace_id = $1 AND assignment.coordinator_user_id = $2
          AND assignment.coordinator_role = 'agency_coordinator'
        FOR SHARE OF assignment, membership`,
      [workspaceId, userId])
    : await db.query<{ id: string; role: string }>(
      `SELECT member.id, member.role
         FROM memberships member
        WHERE member.workspace_id = $1 AND member.user_id = $2
          AND (
            member.scope_mode = 'WORKSPACE' OR (
              member.scope_mode = 'CHAINS'
              AND EXISTS (SELECT 1 FROM promotion_revision_stores scope_store
                           WHERE scope_store.workspace_id = $1 AND scope_store.promotion_revision_id = $3)
              AND NOT EXISTS (
                SELECT 1 FROM promotion_revision_stores scope_store
                 WHERE scope_store.workspace_id = $1 AND scope_store.promotion_revision_id = $3
                   AND NOT EXISTS (
                     SELECT 1 FROM membership_chain_scopes chain_scope
                      WHERE chain_scope.membership_id = member.id AND chain_scope.workspace_id = $1
                        AND chain_scope.chain_id = scope_store.chain_id
                   )
              )
            )
          )
        FOR SHARE OF member`,
      [workspaceId, userId, revisionId]);
  if (!result.rows.length) throw new IssueNotFound();
  if (actorKind === "CLIENT" && !["requester", "client_admin"].includes((result.rows[0] as { role: string }).role)) {
    throw new IssueForbidden();
  }
}

async function transaction<Result>(db: Database, run: (client: TransactionClient) => Promise<Result>): Promise<Result> {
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

function assertUuid(value: string) {
  if (!uuid.safeParse(value).success) throw new IssueNotFound();
}

function parseReasonInput(value: unknown) {
  const parsed = reasonInput.safeParse(value);
  if (!parsed.success) throw new IssueInputError("Neplatný seznam strukturovaných důvodů.");
  return parsed.data;
}

export async function getReasonCatalog(db: Queryable) {
  const result = await db.query<{
    catalogVersionId: string; version: number; catalogLabel: string; publishedAt: Date;
    code: string; label: string; provisional: boolean;
  }>(`
    SELECT version.id AS "catalogVersionId", version.version,
           version.label AS "catalogLabel", version.published_at AS "publishedAt",
           entry.code, entry.label, entry.provisional
      FROM observation_reason_catalog_versions version
      JOIN observation_reason_catalog_entries entry ON entry.catalog_version_id = version.id
     WHERE version.status = 'PUBLISHED'
       AND version.version = (SELECT max(version_no.version)
                                FROM observation_reason_catalog_versions version_no
                               WHERE version_no.status = 'PUBLISHED')
     ORDER BY entry.code`);
  const first = result.rows[0];
  return first ? {
    catalogVersionId: first.catalogVersionId,
    version: first.version,
    label: first.catalogLabel,
    publishedAt: first.publishedAt,
    entries: result.rows.map(({ code, label, provisional }) => ({ code, label, provisional })),
  } : null;
}

async function lockAuthorizedObservation(
  db: Queryable, userId: string, observationId: string, issueOnly = true,
): Promise<AuthorizedObservation> {
  const result = await db.query<AuthorizedObservation>(`
    SELECT observation.id AS "observationId", observation.workspace_id AS "workspaceId",
           observation.promotion_id AS "promotionId", observation.revision_id AS "revisionId",
           observation.store_id AS "storeId", observation.status, observation.observed_at AS "observedAt",
           observation.observed_date::text AS "observedDate", observation.time_precision AS "timePrecision",
           promotion.created_by AS "createdBy", NULL::uuid AS "assignedTo", NULL::timestamptz AS "dueAt",
           NULL::timestamptz AS "resolvedAt", NULL::timestamptz AS "verifiedAt",
           observation.imported_at AS "createdAt",
           CASE WHEN EXISTS (SELECT 1 FROM agency_workspace_assignments assignment
              JOIN agency_memberships agency ON agency.user_id = assignment.coordinator_user_id
               AND agency.role = 'agency_coordinator'
             WHERE assignment.workspace_id = promotion.workspace_id
               AND assignment.coordinator_user_id = $1 AND assignment.coordinator_role = 'agency_coordinator')
             THEN 'AGENCY' ELSE 'CLIENT' END AS "actorKind"
      FROM status_observations observation
      JOIN promotions promotion ON promotion.id = observation.promotion_id
       AND promotion.workspace_id = observation.workspace_id
      JOIN promotion_revisions revision ON revision.id = observation.revision_id
       AND revision.promotion_id = observation.promotion_id AND revision.workspace_id = observation.workspace_id
     WHERE observation.id = $2 ${issueOnly ? "AND observation.status = 'ISSUE'" : ""}
       AND ${authorizedPromotion}
     FOR UPDATE OF observation`,
  [userId, observationId]);
  if (!result.rows[0]) throw new IssueNotFound();
  await lockActorScope(db, userId, result.rows[0].actorKind, result.rows[0].workspaceId, result.rows[0].revisionId);
  return result.rows[0];
}

async function saveObservationReasons(
  db: Queryable, observation: AuthorizedObservation, actorId: string, input: unknown,
) {
  const parsed = parseReasonInput(input);
  const published = await db.query<{ id: string }>(
    "SELECT id FROM observation_reason_catalog_versions WHERE id = $1 AND status = 'PUBLISHED'",
    [parsed.catalogVersionId],
  );
  if (!published.rows.length) throw new IssueInputError("Verze číselníku není publikovaná.");
  const entries = await db.query<{ code: string; label: string }>(
    `SELECT code, label FROM observation_reason_catalog_entries
      WHERE catalog_version_id = $1 AND code = ANY($2::text[]) ORDER BY code`,
    [parsed.catalogVersionId, parsed.codes],
  );
  if (entries.rows.length !== parsed.codes.length) throw new IssueInputError("Některý důvod v této verzi číselníku neexistuje.");
  for (const entry of entries.rows) {
    await db.query(
      `INSERT INTO status_observation_reasons
         (observation_id, workspace_id, promotion_id, revision_id, store_id, observation_status,
          catalog_version_id, reason_code, label_snapshot, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (observation_id, catalog_version_id, reason_code) DO NOTHING`,
      [observation.observationId, observation.workspaceId, observation.promotionId,
        observation.revisionId, observation.storeId, observation.status, parsed.catalogVersionId,
        entry.code, entry.label, actorId],
    );
  }
  return entries.rows;
}

export async function addObservationReasons(
  db: Database, userId: string, observationId: string, input: unknown,
) {
  assertUuid(observationId);
  return transaction(db, async (client) => {
    const observation = await lockAuthorizedObservation(client, userId, observationId, false);
    const entries = await saveObservationReasons(client, observation, userId, input);
    return { observationId, reasons: entries };
  });
}

export async function listObservationReasons(db: Queryable, userId: string, observationId: string) {
  assertUuid(observationId);
  const visible = await db.query<AuthorizedObservation>(`
    SELECT observation.id AS "observationId", observation.workspace_id AS "workspaceId",
           observation.promotion_id AS "promotionId", observation.revision_id AS "revisionId",
           observation.store_id AS "storeId", observation.status, observation.observed_at AS "observedAt",
           observation.observed_date::text AS "observedDate", observation.time_precision AS "timePrecision",
           promotion.created_by AS "createdBy", NULL::uuid AS "assignedTo", NULL::timestamptz AS "dueAt",
           NULL::timestamptz AS "resolvedAt", NULL::timestamptz AS "verifiedAt",
           observation.imported_at AS "createdAt", 'CLIENT' AS "actorKind"
      FROM status_observations observation
      JOIN promotions promotion ON promotion.id = observation.promotion_id AND promotion.workspace_id = observation.workspace_id
      JOIN promotion_revisions revision ON revision.id = observation.revision_id
       AND revision.promotion_id = observation.promotion_id AND revision.workspace_id = observation.workspace_id
     WHERE observation.id = $2 AND ${authorizedPromotion}`,
  [userId, observationId]);
  if (!visible.rows[0]) throw new IssueNotFound();
  const result = await db.query(
    `SELECT catalog_version_id AS "catalogVersionId", reason_code AS code,
            label_snapshot AS label, created_by AS "createdBy", created_at AS "createdAt"
       FROM status_observation_reasons WHERE observation_id = $1 AND workspace_id = $2
      ORDER BY catalog_version_id, reason_code`,
    [observationId, visible.rows[0].workspaceId]);
  return { observationId, reasons: result.rows };
}

function recordColumns(alias = "") {
  const p = alias ? `${alias}.` : "";
  return `${p}id AS "issueId", ${p}workspace_id AS "workspaceId",
    ${p}promotion_id AS "promotionId", ${p}revision_id AS "revisionId",
    ${p}store_id AS "storeId", ${p}observation_id AS "observationId",
    ${p}status, ${p}version, ${p}client_version AS "clientVersion", ${p}created_by AS "createdBy",
    ${p}assigned_to AS "assignedTo", ${p}observed_at AS "observedAt",
    ${p}observed_date::text AS "observedDate", ${p}time_precision AS "timePrecision",
    ${p}due_at AS "dueAt", ${p}resolved_at AS "resolvedAt",
    ${p}verified_at AS "verifiedAt", ${p}created_at AS "createdAt"`;
}

function projectIssue(issue: IssueAccess) {
  const { clientVersion, version, ...visible } = issue;
  return { ...visible, version: issue.actorKind === "CLIENT" ? clientVersion : version };
}

const issueActorKind = `CASE WHEN EXISTS (SELECT 1 FROM agency_workspace_assignments assignment
  JOIN agency_memberships agency ON agency.user_id = assignment.coordinator_user_id
   AND agency.role = 'agency_coordinator'
 WHERE assignment.workspace_id = issue.workspace_id AND assignment.coordinator_user_id = $1
   AND assignment.coordinator_role = 'agency_coordinator')
 THEN 'AGENCY' ELSE 'CLIENT' END`;

const issueAccessFrom = `FROM issues issue
  JOIN promotions promotion ON promotion.id = issue.promotion_id AND promotion.workspace_id = issue.workspace_id
  JOIN promotion_revisions revision ON revision.id = issue.revision_id
   AND revision.promotion_id = issue.promotion_id AND revision.workspace_id = issue.workspace_id`;

export async function createIssue(db: Database, userId: string, promotionId: string, input: unknown) {
  assertUuid(promotionId);
  const parsed = createIssueInput.safeParse(input);
  if (!parsed.success) throw new IssueInputError("Je nutné uvést UUID existujícího pozorování.");
  return transaction(db, (client) => createIssueInTransaction(client, userId, promotionId, parsed.data.observationId));
}

async function createIssueInTransaction(client: TransactionClient, userId: string, promotionId: string, observationId: string) {
    const observation = await lockAuthorizedObservation(client, userId, observationId);
    if (observation.promotionId !== promotionId) throw new IssueNotFound();
    const duplicate = await client.query("SELECT 1 FROM issues WHERE observation_id = $1", [observation.observationId]);
    if (duplicate.rows.length) throw new IssueConflict("Pro toto pozorování již problém existuje.");
    const issue = await client.query<IssueAccess>(
      `INSERT INTO issues
         (workspace_id, promotion_id, revision_id, store_id, observation_id, created_by,
          observed_at, observed_date, time_precision)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING ${recordColumns()}`,
      [observation.workspaceId, observation.promotionId, observation.revisionId, observation.storeId,
        observation.observationId, userId, observation.observedAt, observation.observedDate, observation.timePrecision],
    );
    await insertEvent(client, { ...issue.rows[0], actorKind: observation.actorKind }, 1,
      "CREATED", userId, observation.actorKind, "CLIENT", {});
    return projectIssue({ ...issue.rows[0], actorKind: observation.actorKind });
}

// The HTTP creation flow only accepts current candidates. The workspace lock
// serializes against status import commits; the promotion lock serializes
// against acceptance. Re-evaluate after both locks, in a fresh statement.
// The preliminary write check avoids taking exclusive locks for known readers;
// lockAuthorizedObservation still rechecks the current scope and role under locks.
async function assertCandidateWriter(db: Queryable, userId: string, promotionId: string, observationId: string) {
  const result = await db.query<{ allowed: boolean }>(`
    SELECT (
      EXISTS (SELECT 1 FROM agency_workspace_assignments assignment
        JOIN agency_memberships agency ON agency.user_id = assignment.coordinator_user_id
         AND agency.role = 'agency_coordinator'
       WHERE assignment.workspace_id = promotion.workspace_id
         AND assignment.coordinator_user_id = $1 AND assignment.coordinator_role = 'agency_coordinator')
      OR EXISTS (SELECT 1 FROM memberships member
        WHERE member.workspace_id = promotion.workspace_id AND member.user_id = $1
          AND member.role IN ('requester', 'client_admin'))
    ) AS allowed
    FROM status_observations observation
    JOIN promotions promotion ON promotion.id = observation.promotion_id AND promotion.workspace_id = observation.workspace_id
    JOIN promotion_revisions revision ON revision.id = observation.revision_id
      AND revision.promotion_id = observation.promotion_id AND revision.workspace_id = observation.workspace_id
    WHERE observation.id = $2 AND promotion.id = $3 AND ${authorizedPromotion}`,
  [userId, observationId, promotionId]);
  if (!result.rows[0]) throw new IssueNotFound();
  if (!result.rows[0].allowed) throw new IssueForbidden();
}

export async function createCurrentIssue(db: Database, userId: string, promotionId: string, input: unknown) {
  assertUuid(promotionId);
  const parsed = createIssueInput.safeParse(input);
  if (!parsed.success) throw new IssueInputError("Je nutné uvést UUID existujícího pozorování.");
  return transaction(db, async (client) => {
    if (!await isCurrentIssueCandidate(client, userId, promotionId, parsed.data.observationId)) throw new IssueNotFound();
    await assertCandidateWriter(client, userId, promotionId, parsed.data.observationId);
    const promotion = await client.query<{ workspaceId: string }>(
      `SELECT workspace_id AS "workspaceId" FROM promotions WHERE id = $1`, [promotionId]);
    if (!promotion.rows[0]) throw new IssueNotFound();
    await client.query("SELECT id FROM client_workspaces WHERE id = $1 FOR UPDATE", [promotion.rows[0].workspaceId]);
    await client.query("SELECT id FROM promotions WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [promotionId, promotion.rows[0].workspaceId]);
    if (!await isCurrentIssueCandidate(client, userId, promotionId, parsed.data.observationId)) {
      throw new IssueConflict("Pozorování již není jednoznačně aktuální.");
    }
    return createIssueInTransaction(client, userId, promotionId, parsed.data.observationId);
  });
}

async function authorizedIssue(db: Queryable, userId: string, issueId: string, lock = false): Promise<IssueAccess> {
  assertUuid(issueId);
  const result = await db.query<IssueAccess>(`
    SELECT ${recordColumns("issue")},
      ${issueActorKind} AS "actorKind"
      ${issueAccessFrom}
     WHERE issue.id = $2 AND ${authorizedPromotion}
     ${lock ? "FOR UPDATE OF issue" : ""}`,
  [userId, issueId]);
  if (!result.rows[0]) throw new IssueNotFound();
  return result.rows[0];
}

async function insertEvent(
  db: Queryable, issue: IssueAccess, version: number, eventType: string,
  actorId: string, actorKind: "CLIENT" | "AGENCY", visibility: "CLIENT" | "AGENCY_INTERNAL",
  payload: Record<string, unknown>,
) {
  await db.query(
    `INSERT INTO issue_events
       (issue_id, workspace_id, promotion_id, revision_id, store_id, observation_id,
        version, event_type, actor_id, actor_kind, visibility, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
    [issue.issueId, issue.workspaceId, issue.promotionId, issue.revisionId, issue.storeId,
      issue.observationId, version, eventType, actorId, actorKind, visibility, JSON.stringify(payload)],
  );
}

export async function listIssues(db: Queryable, userId: string, promotionId: string, page = 1) {
  assertUuid(promotionId);
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new IssueInputError("Neplatná stránka.");
  const result = await db.query<IssueAccess & { storeCode: string; chainCode: string; storeName: string }>(`
    SELECT ${recordColumns("issue")}, ${issueActorKind} AS "actorKind",
           store.store_code AS "storeCode", store.chain_code AS "chainCode", store.name AS "storeName"
      FROM issues issue
      JOIN promotions promotion ON promotion.id = issue.promotion_id AND promotion.workspace_id = issue.workspace_id
      JOIN promotion_revisions revision ON revision.id = issue.revision_id
       AND revision.promotion_id = issue.promotion_id AND revision.workspace_id = issue.workspace_id
      JOIN promotion_revision_stores store ON store.workspace_id = issue.workspace_id
       AND store.promotion_id = issue.promotion_id AND store.promotion_revision_id = issue.revision_id
       AND store.store_id = issue.store_id
     WHERE issue.promotion_id = $2 AND ${authorizedPromotion}
     ORDER BY issue.created_at DESC, issue.id LIMIT 51 OFFSET $3`,
  [userId, promotionId, (page - 1) * 50]);
  return { issues: result.rows.slice(0, 50).map((row) => ({
    ...projectIssue(row), storeCode: row.storeCode, chainCode: row.chainCode, storeName: row.storeName,
  })), page, hasMore: result.rows.length > 50 };
}

/** Membership, assignment and issue selection share a single statement snapshot. */
export async function listAgencyIssues(db: Queryable, userId: string, page = 1) {
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new IssueInputError("Neplatná stránka.");
  type Row = {
    issueId: string | null; version: number; status: IssueStatus; assignedTo: string | null;
    assignedName: string | null; dueAt: Date | null; createdAt: Date | null; observedDate: string;
    workspaceName: string; promotionCode: string; promotionTitle: string;
    storeCode: string; chainCode: string; storeName: string;
  };
  const result = await db.query<Row>(`
    WITH coordinator AS (
      SELECT user_id FROM agency_memberships
       WHERE user_id = $1 AND role = 'agency_coordinator'
    )
    SELECT selected.* FROM coordinator
    LEFT JOIN LATERAL (
      SELECT issue.id AS "issueId", issue.version, issue.status,
             issue.assigned_to AS "assignedTo", assignee.display_name AS "assignedName",
             issue.due_at AS "dueAt", issue.created_at AS "createdAt", issue.observed_date::text AS "observedDate",
             workspace.name AS "workspaceName", promotion.promotion_code AS "promotionCode",
             revision.title AS "promotionTitle", store.store_code AS "storeCode",
             store.chain_code AS "chainCode", store.name AS "storeName"
        FROM agency_workspace_assignments assignment
        JOIN issues issue ON issue.workspace_id = assignment.workspace_id
        JOIN client_workspaces workspace ON workspace.id = issue.workspace_id
        JOIN promotions promotion ON promotion.id = issue.promotion_id AND promotion.workspace_id = issue.workspace_id
        JOIN promotion_revisions revision ON revision.id = issue.revision_id
         AND revision.promotion_id = issue.promotion_id AND revision.workspace_id = issue.workspace_id
        JOIN promotion_revision_stores store ON store.workspace_id = issue.workspace_id
         AND store.promotion_id = issue.promotion_id AND store.promotion_revision_id = issue.revision_id
         AND store.store_id = issue.store_id
        LEFT JOIN users assignee ON assignee.id = issue.assigned_to
       WHERE assignment.coordinator_user_id = coordinator.user_id
         AND assignment.coordinator_role = 'agency_coordinator'
       ORDER BY issue.created_at DESC, issue.id
       LIMIT 51 OFFSET $2
    ) selected ON true
    ORDER BY selected."createdAt" DESC NULLS LAST, selected."issueId"`, [userId, (page - 1) * 50]);
  if (!result.rows.length) throw new IssueForbidden();
  const issues = result.rows.filter((row) => row.issueId !== null).slice(0, 50).map((row) => ({
    ...row, issueId: row.issueId!, dueAt: row.dueAt?.toISOString() ?? null, createdAt: row.createdAt?.toISOString() ?? null,
  }));
  return { issues, page, hasMore: result.rows.length > 50 };
}

export async function getIssueTimeline(db: Queryable, userId: string, issueId: string) {
  assertUuid(issueId);
  type TimelineEvent = {
    id: string; version: number; eventType: string; actorId: string;
    actorKind: "CLIENT" | "AGENCY"; occurredAt: string;
    visibility: "CLIENT" | "AGENCY_INTERNAL"; payload: Record<string, unknown>;
  };
  // A single statement gives the aggregate, authorization and events one snapshot.
  const result = await db.query<IssueAccess & { events: TimelineEvent[] }>(`
    WITH visible_issue AS (
      SELECT ${recordColumns("issue")}, ${issueActorKind} AS "actorKind"
        ${issueAccessFrom}
       WHERE issue.id = $2 AND ${authorizedPromotion}
    )
    SELECT visible_issue.*,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'id', event.id, 'version', event.visible_version, 'eventType', event.event_type,
               'actorId', event.actor_id, 'actorKind', event.actor_kind,
               'occurredAt', event.occurred_at, 'visibility', event.visibility, 'payload', event.payload
             ) ORDER BY event.sequence)
             FROM (
               SELECT event.id, event.version AS sequence,
                      CASE WHEN visible_issue."actorKind" = 'AGENCY' THEN event.version
                           ELSE row_number() OVER (ORDER BY event.version)::int END AS visible_version,
                      event.event_type, event.actor_id, event.actor_kind, event.occurred_at,
                      event.visibility, event.payload
                 FROM issue_events event
                WHERE event.issue_id = visible_issue."issueId"
                  AND event.workspace_id = visible_issue."workspaceId"
                  AND (visible_issue."actorKind" = 'AGENCY' OR event.visibility = 'CLIENT')
             ) event
           ), '[]'::jsonb) AS events
      FROM visible_issue`,
    [userId, issueId]);
  if (!result.rows[0]) throw new IssueNotFound();
  const { events, ...issue } = result.rows[0];
  return {
    issue: projectIssue(issue),
    events: events.map((event) => ({ ...event, occurredAt: new Date(event.occurredAt) })),
  };
}

export async function commandIssue(
  db: Database, userId: string, issueId: string, expectedVersion: unknown, input: unknown,
) {
  assertUuid(issueId);
  if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1) {
    throw new IssueInputError("Je nutné uvést kladné expectedVersion.");
  }
  const parsed = commandInput.safeParse(input);
  if (!parsed.success) throw new IssueInputError("Neplatný příkaz k problému.");
  return transaction(db, async (client) => {
    const issue = await authorizedIssue(client, userId, issueId, true);
    await lockActorScope(client, userId, issue.actorKind, issue.workspaceId, issue.revisionId);
    if ((issue.actorKind === "CLIENT" ? issue.clientVersion : issue.version) !== expectedVersion) {
      throw new IssueConflict("Problém se změnil; načtěte aktuální verzi.");
    }
    const command = parsed.data;
    const agencyOnly = ["transition", "assignment", "due_date", "cause_confirmation"].includes(command.type);
    if (agencyOnly && issue.actorKind !== "AGENCY") throw new IssueForbidden();
    const visibility = ("visibility" in command ? command.visibility : undefined) ?? "CLIENT";
    if (visibility === "AGENCY_INTERNAL" && issue.actorKind !== "AGENCY") throw new IssueForbidden();
    const nextVersion = issue.version + 1;
    const clientIncrement = visibility === "CLIENT" ? 1 : 0;
    let eventType: string;
    let payload: Record<string, unknown>;
    if (command.type === "transition") {
      const allowed = (issue.status === "OPEN" && command.status === "IN_PROGRESS")
        || (issue.status === "IN_PROGRESS" && command.status === "RESOLVED")
        || (issue.status === "RESOLVED" && command.status === "VERIFIED");
      if (!allowed) throw new IssueConflict("Přechod stavu není povolen.");
      const timeColumn = command.status === "RESOLVED" ? ", resolved_at = now()" :
        command.status === "VERIFIED" ? ", verified_at = now()" : "";
      await client.query(
        `UPDATE issues SET status = $2, version = $3, client_version = client_version + $4${timeColumn} WHERE id = $1`,
        [issueId, command.status, nextVersion, clientIncrement]);
      eventType = "STATUS_CHANGED";
      payload = { from: issue.status, to: command.status };
    } else if (command.type === "assignment") {
      if (command.assignedTo) {
        const assigned = await client.query(
          `SELECT 1 FROM agency_memberships membership
            JOIN agency_workspace_assignments assignment
              ON assignment.coordinator_user_id = membership.user_id
             AND assignment.workspace_id = $2 AND assignment.coordinator_role = 'agency_coordinator'
           WHERE membership.user_id = $1 AND membership.role = 'agency_coordinator'
           FOR SHARE OF membership, assignment`,
          [command.assignedTo, issue.workspaceId]);
        if (!assigned.rows.length) throw new IssueInputError("Přiřazený uživatel není aktivním koordinátorem tohoto pracovního prostoru.");
      }
      if (command.assignedTo === issue.assignedTo) throw new IssueConflict("Přiřazení se nezměnilo.");
      await client.query("UPDATE issues SET assigned_to = $2, version = $3, client_version = client_version + $4 WHERE id = $1", [issueId, command.assignedTo, nextVersion, clientIncrement]);
      eventType = "ASSIGNED";
      payload = { from: issue.assignedTo, to: command.assignedTo };
    } else if (command.type === "due_date") {
      const dueAt = command.dueAt ? new Date(command.dueAt) : null;
      if (dueAt?.getTime() === issue.dueAt?.getTime()) throw new IssueConflict("Termín se nezměnil.");
      await client.query("UPDATE issues SET due_at = $2, version = $3, client_version = client_version + $4 WHERE id = $1", [issueId, dueAt, nextVersion, clientIncrement]);
      eventType = "DUE_DATE_CHANGED";
      payload = { from: issue.dueAt, to: dueAt };
    } else {
      eventType = command.type === "comment" ? "COMMENT_ADDED" : command.type === "action_taken" ? "ACTION_TAKEN" :
        command.type === "proposed_solution" ? "PROPOSED_SOLUTION" : "CAUSE_CONFIRMED";
      payload = { text: command.text };
      await client.query("UPDATE issues SET version = $2, client_version = client_version + $3 WHERE id = $1", [issueId, nextVersion, clientIncrement]);
    }
    await insertEvent(client, issue, nextVersion, eventType, userId, issue.actorKind, visibility, payload);
    return projectIssue(await authorizedIssue(client, userId, issueId));
  });
}
