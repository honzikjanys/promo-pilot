import { z } from "zod";
import type { Database, TransactionClient } from "@/lib/db-types";

export type CommentTarget = "promotions" | "stores";
export type CommentVisibility = "CLIENT" | "AGENCY_INTERNAL";
export type RecordComment = {
  id: string;
  text: string;
  actorKind: "CLIENT" | "AGENCY";
  createdAt: string;
  visibility: CommentVisibility;
};
export class CommentNotFound extends Error {}
export class CommentForbidden extends Error {}
export class CommentInputError extends Error {}

const inputSchema = z.object({
  text: z.string().trim().refine((text) => [...text].length >= 10 && [...text].length <= 2000),
  visibility: z.enum(["CLIENT", "AGENCY_INTERNAL"]).default("CLIENT"),
}).strict();

// SQL identifiers are chosen exclusively from this closed, server-owned map.
const targetSql = {
  promotions: { table: "promotions", column: "promotion_id" },
  stores: { table: "stores", column: "store_id" },
} as const;

async function transaction<T>(db: Database, write: boolean, run: (client: TransactionClient) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query(write ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

async function authorize(
  client: TransactionClient, userId: string, target: CommentTarget, targetId: string, write: boolean,
) {
  if (!z.uuid().safeParse(targetId).success) throw new CommentNotFound();
  const row = (await client.query<{ workspaceId: string; chainId?: string }>(
    `SELECT workspace_id AS "workspaceId"${target === "stores" ? ', chain_id AS "chainId"' : ""}
       FROM ${targetSql[target].table} WHERE id = $1 ${write ? "FOR UPDATE" : ""}`, [targetId],
  )).rows[0];
  if (!row) throw new CommentNotFound();
  const agency = await client.query(
    `SELECT assignment.id FROM agency_workspace_assignments assignment
       JOIN agency_memberships membership ON membership.user_id = assignment.coordinator_user_id
        AND membership.role = 'agency_coordinator'
      WHERE assignment.workspace_id = $1 AND assignment.coordinator_user_id = $2
        AND assignment.coordinator_role = 'agency_coordinator'
      ${write ? "FOR SHARE OF assignment, membership" : ""}`, [row.workspaceId, userId]);
  if (agency.rows.length) return { ...row, actorKind: "AGENCY" as const, canWrite: true };

  // Scope writers lock the parent membership before modifying its allowlist.
  // Acquire the same lock before evaluating scope in a fresh statement on writes.
  const member = (await client.query<{ id: string; role: string; scopeMode: string }>(
    `SELECT id, role, scope_mode AS "scopeMode" FROM memberships
      WHERE workspace_id = $1 AND user_id = $2 ${write ? "FOR SHARE" : ""}`, [row.workspaceId, userId],
  )).rows[0];
  if (!member) throw new CommentNotFound();
  if (member.scopeMode !== "WORKSPACE") {
    const scope = target === "stores"
      ? await client.query(
        `SELECT 1 FROM membership_chain_scopes
          WHERE membership_id = $1 AND workspace_id = $2 AND chain_id = $3`,
        [member.id, row.workspaceId, row.chainId])
      : await client.query(
        `SELECT 1 WHERE EXISTS (
           SELECT 1 FROM promotion_revisions WHERE promotion_id = $3 AND workspace_id = $2
         ) AND NOT EXISTS (
           SELECT 1 FROM promotion_revisions revision
            WHERE revision.promotion_id = $3 AND revision.workspace_id = $2 AND (
              NOT EXISTS (SELECT 1 FROM promotion_revision_stores snapshot
                WHERE snapshot.promotion_revision_id = revision.id AND snapshot.workspace_id = $2)
              OR EXISTS (
                SELECT 1 FROM promotion_revision_stores snapshot
                 WHERE snapshot.promotion_revision_id = revision.id AND snapshot.workspace_id = $2
                   AND NOT EXISTS (
                     SELECT 1 FROM membership_chain_scopes allowed
                      WHERE allowed.membership_id = $1 AND allowed.workspace_id = $2
                        AND allowed.chain_id = snapshot.chain_id
                   )
              )
            )
         )`, [member.id, row.workspaceId, targetId]);
    // A stable thread can discuss any historical revision, not just the current one.
    if (member.scopeMode !== "CHAINS" || !scope.rows.length) throw new CommentNotFound();
  }
  const canWrite = ["requester", "client_admin"].includes(member.role);
  if (write && !canWrite) throw new CommentForbidden();
  return { ...row, actorKind: "CLIENT" as const, canWrite };
}

export async function listRecordComments(
  db: Database, userId: string, target: CommentTarget, targetId: string, page = 1,
) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new CommentInputError();
  return transaction(db, false, async (client) => {
    const access = await authorize(client, userId, target, targetId, false);
    const result = await client.query<RecordComment>(
      `SELECT id, body AS text, actor_kind AS "actorKind", created_at AS "createdAt", visibility
         FROM record_comments WHERE workspace_id = $1 AND ${targetSql[target].column} = $2
          AND ($3::boolean OR visibility = 'CLIENT')
        ORDER BY created_at, id LIMIT 51 OFFSET $4`,
      [access.workspaceId, targetId, access.actorKind === "AGENCY", (page - 1) * 50]);
    return {
      comments: result.rows.slice(0, 50), page, hasMore: result.rows.length > 50,
      canWrite: access.canWrite, canUseInternal: access.actorKind === "AGENCY",
    };
  });
}

export async function addRecordComment(
  db: Database, userId: string, target: CommentTarget, targetId: string, input: unknown,
) {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new CommentInputError();
  return transaction(db, true, async (client) => {
    const access = await authorize(client, userId, target, targetId, true);
    if (parsed.data.visibility === "AGENCY_INTERNAL" && access.actorKind !== "AGENCY") throw new CommentForbidden();
    const result = await client.query<RecordComment>(
      `INSERT INTO record_comments
        (workspace_id, ${targetSql[target].column}, actor_id, actor_kind, visibility, body)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, body AS text, actor_kind AS "actorKind", created_at AS "createdAt", visibility`,
      [access.workspaceId, targetId, userId, access.actorKind, parsed.data.visibility, parsed.data.text]);
    return result.rows[0];
  });
}

/** Coordinator-only entry points; does not grant access to the client editing UI. */
export async function listAssignedCommentTargets(db: Database, userId: string, page = 1) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new CommentInputError();
  const result = await db.query<{ id: string; label: string; target: CommentTarget }>(
    `WITH assigned AS (
       SELECT assignment.workspace_id FROM agency_workspace_assignments assignment
        JOIN agency_memberships membership ON membership.user_id = assignment.coordinator_user_id
         AND membership.role = 'agency_coordinator'
       WHERE assignment.coordinator_user_id = $1 AND assignment.coordinator_role = 'agency_coordinator'
     ), targets AS (
       SELECT promotion.id, workspace.name || ' · Promoce ' || promotion.promotion_code AS label,
              'promotions'::text AS target
         FROM promotions promotion JOIN assigned ON assigned.workspace_id = promotion.workspace_id
         JOIN client_workspaces workspace ON workspace.id = promotion.workspace_id
       UNION ALL
       SELECT store.id, workspace.name || ' · Prodejna ' || chain.chain_code || '/' || store.store_code || ' · ' || store.name,
              'stores'::text
         FROM stores store JOIN assigned ON assigned.workspace_id = store.workspace_id
         JOIN client_workspaces workspace ON workspace.id = store.workspace_id
         JOIN chains chain ON chain.id = store.chain_id AND chain.workspace_id = store.workspace_id
     )
     SELECT * FROM targets ORDER BY label, target, id LIMIT 51 OFFSET $2`, [userId, (page - 1) * 50]);
  return { targets: result.rows.slice(0, 50), hasMore: result.rows.length > 50 };
}
