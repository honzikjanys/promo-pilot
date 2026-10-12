import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";

const promotionTypes = [
  "CDU",
  "Letakova akce",
  "Ukol",
  "Info o letaku",
  "Ticha promocni akce",
] as const;

export const promotionInputSchema = z.object({
  workspaceId: z.uuid(),
  code: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  productName: z.string().trim().min(1).max(300),
  type: z.enum(promotionTypes),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
}).refine((promotion) => promotion.startDate <= promotion.endDate, {
  message: "Datum do nesmí být před datem od.",
  path: ["endDate"],
});

export type PromotionInput = z.infer<typeof promotionInputSchema>;

export interface Workspace {
  id: string;
  name: string;
  role: "client_admin" | "requester" | "reader";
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
  createdAt: Date;
}

export class WorkspaceAccessError extends Error {}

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
): Promise<PromotionSummary | null> {
  const result = await db.query<PromotionSummary>(
    `SELECT p.id, p.workspace_id AS "workspaceId", p.promotion_code AS code, r.id AS "revisionId",
            r.revision_no AS "revisionNo", r.title,
            r.product_name AS "productName", r.promotion_type AS type,
            r.start_date::text AS "startDate", r.end_date::text AS "endDate",
            r.created_at AS "createdAt"
       FROM promotions p
       JOIN memberships m
         ON m.workspace_id = p.workspace_id AND m.user_id = $1
       JOIN promotion_revisions r
         ON r.id = p.current_revision_id
        AND r.promotion_id = p.id
        AND r.workspace_id = p.workspace_id
      WHERE p.id = $2`,
    [userId, promotionId],
  );
  return result.rows[0] ?? null;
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
    if (workspace.role === "reader") {
      throw new WorkspaceAccessError("Workspace access denied");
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
    const snapshot = {
      schemaVersion: 1,
      code: promotion.promotion_code,
      title: input.title,
      productName: input.productName,
      type: input.type,
      startDate: input.startDate,
      endDate: input.endDate,
    };
    const snapshotJson = JSON.stringify(snapshot);
    const contentHash = createHash("sha256").update(snapshotJson).digest("hex");
    const revisionResult = await client.query<PromotionSummary>(
      `INSERT INTO promotion_revisions
         (promotion_id, workspace_id, revision_no, title, product_name,
          promotion_type, start_date, end_date, snapshot, content_hash, created_by)
       VALUES ($1, $2, 1, $3, $4, $5, $6::date, $7::date, $8::jsonb, $9, $10)
      RETURNING id AS "revisionId", revision_no AS "revisionNo", title,
                 product_name AS "productName", promotion_type AS type,
                 start_date::text AS "startDate", end_date::text AS "endDate",
                 created_at AS "createdAt"`,
      [promotion.id, workspace.id, input.title, input.productName, input.type,
        input.startDate, input.endDate, snapshotJson, contentHash, userId],
    );
    const revision = revisionResult.rows[0];
    await client.query(
      `UPDATE promotions SET current_revision_id = $1 WHERE id = $2 AND workspace_id = $3`,
      [revision.revisionId, promotion.id, workspace.id],
    );
    await client.query("COMMIT");
    return {
      ...revision,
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