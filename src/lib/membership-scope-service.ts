import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";

export const membershipScopeInputSchema = z.object({
  scopeMode: z.enum(["WORKSPACE", "CHAINS"]),
  chainIds: z.array(z.uuid()).max(1000).transform((ids) => ids.map((id) => id.toLowerCase())),
}).strict().superRefine((scope, context) => {
  if (new Set(scope.chainIds).size !== scope.chainIds.length) {
    context.addIssue({ code: "custom", path: ["chainIds"], message: "Řetězec může být uveden pouze jednou." });
  }
  if (scope.scopeMode === "WORKSPACE" && scope.chainIds.length) {
    context.addIssue({ code: "custom", path: ["chainIds"], message: "Celoplošný scope nesmí obsahovat řetězce." });
  }
});

export type MembershipScopeInput = z.infer<typeof membershipScopeInputSchema>;
export type MembershipScope = MembershipScopeInput & { memberUserId: string; workspaceId: string };

export class MembershipScopeNotFound extends Error {}
export class MembershipScopeForbidden extends Error {}
export class MembershipScopeInvalid extends Error {}

type MembershipRow = {
  id: string;
  userId: string;
  role: string;
  scopeMode: "WORKSPACE" | "CHAINS";
};

async function requireClientAdmin(db: Queryable, userId: string, workspaceId: string) {
  const result = await db.query<{ role: string }>(
    `SELECT role FROM memberships
      WHERE user_id = $1 AND workspace_id = $2`,
    [userId, workspaceId],
  );
  const membership = result.rows[0];
  if (!membership) throw new MembershipScopeNotFound();
  if (membership.role !== "client_admin") throw new MembershipScopeForbidden();
}

async function readScope(db: Queryable, membership: MembershipRow, workspaceId: string): Promise<MembershipScope> {
  const result = await db.query<{ chainId: string }>(
    `SELECT chain_id AS "chainId" FROM membership_chain_scopes
      WHERE membership_id = $1 AND workspace_id = $2 ORDER BY chain_id`,
    [membership.id, workspaceId],
  );
  return {
    workspaceId,
    memberUserId: membership.userId,
    scopeMode: membership.scopeMode,
    chainIds: result.rows.map((row) => row.chainId),
  };
}

export async function getMembershipScope(
  db: Database,
  actorUserId: string,
  workspaceId: string,
  memberUserId: string,
): Promise<MembershipScope> {
  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await requireClientAdmin(client, actorUserId, workspaceId);
    const result = await client.query<MembershipRow>(
      `SELECT id, user_id AS "userId", role, scope_mode AS "scopeMode"
         FROM memberships WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, memberUserId],
    );
    const membership = result.rows[0];
    if (!membership) throw new MembershipScopeNotFound();
    const scope = await readScope(client, membership, workspaceId);
    await client.query("COMMIT");
    return scope;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function setMembershipScope(
  db: Database,
  actorUserId: string,
  workspaceId: string,
  memberUserId: string,
  input: MembershipScopeInput,
): Promise<MembershipScope> {
  const canonicalActorId = actorUserId.toLowerCase();
  const canonicalMemberId = memberUserId.toLowerCase();
  const chainIds = input.chainIds.map((id) => id.toLowerCase());
  if (new Set(chainIds).size !== chainIds.length) throw new MembershipScopeInvalid("Řetězec může být uveden pouze jednou.");
  if (input.scopeMode === "WORKSPACE" && chainIds.length) {
    throw new MembershipScopeInvalid("Celoplošný scope nesmí obsahovat řetězce.");
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<MembershipRow>(
      `SELECT id, user_id AS "userId", role, scope_mode AS "scopeMode"
         FROM memberships
        WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])
        ORDER BY id
        FOR UPDATE`,
      [workspaceId, [canonicalActorId, canonicalMemberId]],
    );
    const actor = result.rows.find((row) => row.userId === canonicalActorId);
    if (!actor) throw new MembershipScopeNotFound();
    if (actor.role !== "client_admin") throw new MembershipScopeForbidden();
    const membership = result.rows.find((row) => row.userId === canonicalMemberId);
    if (!membership) throw new MembershipScopeNotFound();

    if (chainIds.length) {
      const chains = await client.query<{ id: string }>(
        "SELECT id FROM chains WHERE workspace_id = $1 AND id = ANY($2::uuid[])",
        [workspaceId, chainIds],
      );
      if (chains.rows.length !== chainIds.length) throw new MembershipScopeInvalid("Řetězec nepatří do pracovního prostoru.");
    }

    const previous = await readScope(client, membership, workspaceId);
    const next: MembershipScope = { workspaceId, memberUserId: membership.userId, scopeMode: input.scopeMode, chainIds };
    const previousKey = JSON.stringify({ scopeMode: previous.scopeMode, chainIds: previous.chainIds });
    const nextKey = JSON.stringify({ scopeMode: next.scopeMode, chainIds: [...next.chainIds].sort() });
    if (previousKey !== nextKey) {
      await client.query("UPDATE memberships SET scope_mode = $2 WHERE id = $1", [membership.id, input.scopeMode]);
      await client.query("DELETE FROM membership_chain_scopes WHERE membership_id = $1", [membership.id]);
      if (input.chainIds.length) {
        await client.query(
          `INSERT INTO membership_chain_scopes (membership_id, workspace_id, chain_id)
           SELECT $1, $2, chain_id FROM unnest($3::uuid[]) AS chain_id`,
          [membership.id, workspaceId, chainIds],
        );
      }
      await client.query(
        `INSERT INTO membership_scope_audit
           (workspace_id, membership_id, actor_user_id, previous_scope, new_scope)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)`,
        [
          workspaceId,
          membership.id,
          canonicalActorId,
          JSON.stringify({ scopeMode: previous.scopeMode, chainIds: previous.chainIds }),
          JSON.stringify({ scopeMode: next.scopeMode, chainIds: [...next.chainIds].sort() }),
        ],
      );
    }
    await client.query("COMMIT");
    return next;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
