import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";

const storeIdsSchema = z.array(z.uuid()).min(1).max(2000);

export const storePanelListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const storePanelRevisionQuerySchema = z.object({
  beforeRevision: z.coerce.number().int().min(1).max(2_147_483_647),
  limit: z.coerce.number().int().min(1).max(20).default(5),
});

export const createStorePanelSchema = z.object({
  workspaceId: z.uuid(),
  name: z.string().trim().min(1).max(200),
  storeIds: storeIdsSchema,
  acknowledgeUnserviceable: z.boolean().default(false),
}).superRefine((input, context) => {
  if (new Set(input.storeIds).size !== input.storeIds.length) {
    context.addIssue({ code: "custom", path: ["storeIds"], message: "Prodejna je v seznamu vícekrát." });
  }
});

export const updateStorePanelSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  storeIds: storeIdsSchema.optional(),
  acknowledgeUnserviceable: z.boolean().default(false),
}).superRefine((input, context) => {
  if (input.name === undefined && input.storeIds === undefined) {
    context.addIssue({ code: "custom", message: "Změňte název panelu nebo jeho prodejny." });
  }
  if (input.storeIds && new Set(input.storeIds).size !== input.storeIds.length) {
    context.addIssue({ code: "custom", path: ["storeIds"], message: "Prodejna je v seznamu vícekrát." });
  }
});

export type CreateStorePanelInput = z.infer<typeof createStorePanelSchema>;
export type UpdateStorePanelInput = z.infer<typeof updateStorePanelSchema>;

export interface StorePanelMember {
  storeId: string;
  chainId: string;
  chainCode: string;
  storeCode: string;
  name: string;
  street: string | null;
  city: string | null;
  isServiceable: boolean;
}

export interface StorePanelRevision {
  id: string;
  revisionNo: number;
  name: string;
  createdAt: Date;
  members: StorePanelMember[];
}

export interface StorePanel {
  id: string;
  workspaceId: string;
  name: string;
  currentRevisionId: string;
  currentRevision: StorePanelRevision;
  revisionCount: number;
  createdAt: Date;
}

export interface StorePanelPage {
  panels: StorePanel[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface StorePanelRevisionPage {
  revisions: StorePanelRevision[];
  hasMore: boolean;
}

interface Membership {
  role: "client_admin" | "requester" | "reader" | "approver";
}

interface StoreSnapshot extends StorePanelMember {
  workspaceId: string;
}

export class StorePanelAccessError extends Error {}
export class StorePanelForbiddenError extends Error {}
export class StorePanelNotFoundError extends Error {}
export class StorePanelValidationError extends Error {}
export class StorePanelConflictError extends Error {}

async function requireMembership(
  db: Queryable,
  userId: string,
  workspaceId: string,
  lock = false,
): Promise<Membership> {
  const result = await db.query<Membership>(
    `SELECT role FROM memberships
      WHERE user_id = $1 AND workspace_id = $2
      ${lock ? "FOR SHARE" : ""}`,
    [userId, workspaceId],
  );
  const membership = result.rows[0];
  if (!membership) throw new StorePanelAccessError("Workspace access denied");
  return membership;
}

async function assertWritable(db: Queryable, userId: string, workspaceId: string): Promise<void> {
  const membership = await requireMembership(db, userId, workspaceId, true);
  if (membership.role === "reader" || membership.role === "approver") {
    throw new StorePanelForbiddenError("Workspace is read-only");
  }
}

async function loadSnapshots(
  db: Queryable,
  workspaceId: string,
  storeIds: string[],
  acknowledgeUnserviceable: boolean,
): Promise<StoreSnapshot[]> {
  if (new Set(storeIds).size !== storeIds.length) {
    throw new StorePanelValidationError("Prodejna je v seznamu vícekrát.");
  }
  if (storeIds.length === 0) throw new StorePanelValidationError("Panel musí obsahovat alespoň jednu prodejnu.");
  const result = await db.query<StoreSnapshot>(
    `SELECT s.id AS "storeId", s.workspace_id AS "workspaceId", s.chain_id AS "chainId",
            c.chain_code AS "chainCode", s.store_code AS "storeCode", s.name,
            s.street, s.city, s.is_serviceable AS "isServiceable"
       FROM stores s
       JOIN chains c ON c.id = s.chain_id AND c.workspace_id = s.workspace_id
      WHERE s.workspace_id = $1 AND s.id = ANY($2::uuid[])
      FOR SHARE OF s, c`,
    [workspaceId, storeIds],
  );
  if (result.rows.length !== storeIds.length) {
    throw new StorePanelValidationError("Jedna nebo více prodejen v tomto pracovním prostoru neexistuje.");
  }
  if (!acknowledgeUnserviceable && result.rows.some((store) => !store.isServiceable)) {
    throw new StorePanelValidationError("Neservisovatelné prodejny vyžadují výslovné potvrzení.");
  }
  return result.rows;
}

async function insertRevision(
  db: Queryable,
  input: {
    panelId: string;
    workspaceId: string;
    revisionNo: number;
    name: string;
    userId: string;
    storeIds: string[];
  },
): Promise<StorePanelRevision> {
  const revisionResult = await db.query<{ id: string; createdAt: Date }>(
    `INSERT INTO store_panel_revisions (panel_id, workspace_id, revision_no, panel_name, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, created_at AS "createdAt"`,
    [input.panelId, input.workspaceId, input.revisionNo, input.name, input.userId],
  );
  const revision = revisionResult.rows[0];
  await db.query(
    `INSERT INTO store_panel_revision_stores
       (panel_revision_id, panel_id, workspace_id, store_id, chain_id, store_code,
        chain_code, store_name, street, city, is_serviceable)
     SELECT $1, $2, $3, s.id, s.chain_id, s.store_code,
            c.chain_code, s.name, s.street, s.city, s.is_serviceable
       FROM stores s
       JOIN chains c ON c.id = s.chain_id AND c.workspace_id = s.workspace_id
      WHERE s.workspace_id = $3 AND s.id = ANY($4::uuid[])
      ORDER BY c.chain_code, s.store_code, s.id`,
    [revision.id, input.panelId, input.workspaceId, input.storeIds],
  );
  const sealed = await db.query(
    `UPDATE store_panel_revisions SET sealed_at = now()
      WHERE id = $1 AND sealed_at IS NULL
      RETURNING id`,
    [revision.id],
  );
  if (!sealed.rows[0]) throw new Error("Store panel revision could not be sealed");
  const members = await db.query<StorePanelMember>(
    `SELECT store_id AS "storeId", chain_id AS "chainId", chain_code AS "chainCode",
            store_code AS "storeCode", store_name AS name, street, city,
            is_serviceable AS "isServiceable"
       FROM store_panel_revision_stores
      WHERE panel_revision_id = $1
      ORDER BY chain_code, store_code, store_id`,
    [revision.id],
  );
  return {
    id: revision.id,
    revisionNo: input.revisionNo,
    name: input.name,
    createdAt: revision.createdAt,
    members: members.rows,
  };
}

export async function listStorePanels(
  db: Queryable,
  userId: string,
  workspaceId: string,
  paging: z.infer<typeof storePanelListQuerySchema>,
): Promise<StorePanelPage> {
  await requireMembership(db, userId, workspaceId);
  const panelResult = await db.query<Omit<StorePanel, "currentRevision">>(
    `SELECT p.id, p.workspace_id AS "workspaceId", p.name,
            p.current_revision_id AS "currentRevisionId", p.created_at AS "createdAt",
            (SELECT count(*)::integer FROM store_panel_revisions all_revisions
              WHERE all_revisions.panel_id = p.id) AS "revisionCount"
       FROM store_panels p
      WHERE p.workspace_id = $1
      ORDER BY lower(p.name), p.id
      LIMIT $2 OFFSET $3`,
    [workspaceId, paging.pageSize + 1, (paging.page - 1) * paging.pageSize],
  );
  const hasMore = panelResult.rows.length > paging.pageSize;
  const panels = panelResult.rows.slice(0, paging.pageSize);
  if (panels.length === 0) {
    return { panels: [], page: paging.page, pageSize: paging.pageSize, hasMore: false };
  }

  const revisions = await db.query<{
    id: string;
    panelId: string;
    revisionNo: number;
    name: string;
    createdAt: Date;
  }>(
    `SELECT id, panel_id AS "panelId", revision_no AS "revisionNo",
            panel_name AS name, created_at AS "createdAt"
       FROM store_panel_revisions
      WHERE workspace_id = $1 AND id = ANY($2::uuid[])
      ORDER BY panel_id`,
    [workspaceId, panels.map((panel) => panel.currentRevisionId)],
  );
  const revisionIds = revisions.rows.map((revision) => revision.id);
  const members = revisionIds.length
    ? await db.query<StorePanelMember & { panelRevisionId: string }>(
      `SELECT panel_revision_id AS "panelRevisionId", store_id AS "storeId",
              chain_id AS "chainId", chain_code AS "chainCode", store_code AS "storeCode",
              store_name AS name, street, city, is_serviceable AS "isServiceable"
         FROM store_panel_revision_stores
        WHERE workspace_id = $1 AND panel_revision_id = ANY($2::uuid[])
        ORDER BY chain_code, store_code, store_id`,
      [workspaceId, revisionIds],
    )
    : { rows: [] as (StorePanelMember & { panelRevisionId: string })[] };
  const revisionsByPanel = new Map<string, StorePanelRevision[]>();
  for (const revision of revisions.rows) {
    const snapshot: StorePanelRevision = {
      id: revision.id,
      revisionNo: revision.revisionNo,
      name: revision.name,
      createdAt: revision.createdAt,
      members: members.rows
        .filter((member) => member.panelRevisionId === revision.id)
        .map((member) => ({
          storeId: member.storeId,
          chainId: member.chainId,
          chainCode: member.chainCode,
          storeCode: member.storeCode,
          name: member.name,
          street: member.street,
          city: member.city,
          isServiceable: member.isServiceable,
        })),
    };
    const list = revisionsByPanel.get(revision.panelId) ?? [];
    list.push(snapshot);
    revisionsByPanel.set(revision.panelId, list);
  }

  return {
    panels: panels.map((panel) => {
    const history = revisionsByPanel.get(panel.id) ?? [];
    const currentRevision = history.find((revision) => revision.id === panel.currentRevisionId);
    if (!currentRevision) throw new Error("Store panel current revision is missing");
    return { ...panel, currentRevision };
    }),
    page: paging.page,
    pageSize: paging.pageSize,
    hasMore,
  };
}

export async function listStorePanelRevisions(
  db: Queryable,
  userId: string,
  panelId: string,
  beforeRevision: number,
  limit: number,
): Promise<StorePanelRevisionPage> {
  const panel = await db.query<{ workspaceId: string }>(
    `SELECT workspace_id AS "workspaceId" FROM store_panels WHERE id = $1`,
    [panelId],
  );
  const workspaceId = panel.rows[0]?.workspaceId;
  if (!workspaceId) throw new StorePanelNotFoundError("Store panel not found");
  await requireMembership(db, userId, workspaceId);

  const revisionResult = await db.query<{
    id: string;
    revisionNo: number;
    name: string;
    createdAt: Date;
  }>(
    `SELECT id, revision_no AS "revisionNo", panel_name AS name, created_at AS "createdAt"
       FROM store_panel_revisions
      WHERE workspace_id = $1 AND panel_id = $2 AND revision_no < $3
      ORDER BY revision_no DESC
      LIMIT $4`,
    [workspaceId, panelId, beforeRevision, limit + 1],
  );
  const hasMore = revisionResult.rows.length > limit;
  const revisions = revisionResult.rows.slice(0, limit);
  const revisionIds = revisions.map((revision) => revision.id);
  const members = revisionIds.length
    ? await db.query<StorePanelMember & { panelRevisionId: string }>(
      `SELECT panel_revision_id AS "panelRevisionId", store_id AS "storeId",
              chain_id AS "chainId", chain_code AS "chainCode", store_code AS "storeCode",
              store_name AS name, street, city, is_serviceable AS "isServiceable"
         FROM store_panel_revision_stores
        WHERE workspace_id = $1 AND panel_revision_id = ANY($2::uuid[])
        ORDER BY panel_revision_id, chain_code, store_code, store_id`,
      [workspaceId, revisionIds],
    )
    : { rows: [] as (StorePanelMember & { panelRevisionId: string })[] };

  return {
    revisions: revisions.map((revision) => ({
      ...revision,
      members: members.rows
        .filter((member) => member.panelRevisionId === revision.id)
        .map((member) => ({
          storeId: member.storeId,
          chainId: member.chainId,
          chainCode: member.chainCode,
          storeCode: member.storeCode,
          name: member.name,
          street: member.street,
          city: member.city,
          isServiceable: member.isServiceable,
        })),
    })),
    hasMore,
  };
}

export async function createStorePanel(
  db: Database,
  userId: string,
  input: CreateStorePanelInput,
): Promise<StorePanel> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await assertWritable(client, userId, input.workspaceId);
    await loadSnapshots(client, input.workspaceId, input.storeIds, input.acknowledgeUnserviceable);
    const panelResult = await client.query<{ id: string; createdAt: Date }>(
      `INSERT INTO store_panels (workspace_id, name, created_by)
       VALUES ($1, $2, $3)
       RETURNING id, created_at AS "createdAt"`,
      [input.workspaceId, input.name, userId],
    );
    const panel = panelResult.rows[0];
    const revision = await insertRevision(client, {
      panelId: panel.id,
      workspaceId: input.workspaceId,
      revisionNo: 1,
      name: input.name,
      userId,
      storeIds: input.storeIds,
    });
    await client.query(
      `UPDATE store_panels SET current_revision_id = $1
        WHERE id = $2 AND workspace_id = $3 AND current_revision_id IS NULL`,
      [revision.id, panel.id, input.workspaceId],
    );
    await client.query("COMMIT");
    return {
      id: panel.id,
      workspaceId: input.workspaceId,
      name: input.name,
      currentRevisionId: revision.id,
      currentRevision: revision,
      revisionCount: 1,
      createdAt: panel.createdAt,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function updateStorePanel(
  db: Database,
  userId: string,
  panelId: string,
  input: UpdateStorePanelInput & { expectedRevision: number },
): Promise<StorePanel> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const lookup = await client.query<{ workspaceId: string }>(
      `SELECT workspace_id AS "workspaceId" FROM store_panels WHERE id = $1`,
      [panelId],
    );
    const workspaceId = lookup.rows[0]?.workspaceId;
    if (!workspaceId) throw new StorePanelNotFoundError("Store panel not found");
    await assertWritable(client, userId, workspaceId);

    const panelResult = await client.query<{
      id: string;
      workspaceId: string;
      name: string;
      currentRevisionId: string;
      currentRevisionNo: number;
      createdAt: Date;
    }>(
      `SELECT p.id, p.workspace_id AS "workspaceId", p.name,
              p.current_revision_id AS "currentRevisionId",
              r.revision_no AS "currentRevisionNo", p.created_at AS "createdAt"
         FROM store_panels p
         JOIN store_panel_revisions r
           ON r.id = p.current_revision_id AND r.panel_id = p.id AND r.workspace_id = p.workspace_id
        WHERE p.id = $1 AND p.workspace_id = $2
        FOR UPDATE OF p`,
      [panelId, workspaceId],
    );
    const panel = panelResult.rows[0];
    if (!panel) throw new StorePanelNotFoundError("Store panel not found");
    if (panel.currentRevisionNo !== input.expectedRevision) {
      throw new StorePanelConflictError("Panel was updated by another user");
    }

    const storeIds = input.storeIds ?? (await client.query<{ storeId: string }>(
      `SELECT store_id AS "storeId" FROM store_panel_revision_stores
        WHERE panel_revision_id = $1`,
      [panel.currentRevisionId],
    )).rows.map((store) => store.storeId);
    await loadSnapshots(client, workspaceId, storeIds, input.acknowledgeUnserviceable);
    const name = input.name ?? panel.name;
    const revision = await insertRevision(client, {
      panelId: panel.id,
      workspaceId,
      revisionNo: panel.currentRevisionNo + 1,
      name,
      userId,
      storeIds,
    });
    const updated = await client.query(
      `UPDATE store_panels
          SET name = $1, current_revision_id = $2
        WHERE id = $3 AND workspace_id = $4 AND current_revision_id = $5
        RETURNING id`,
      [name, revision.id, panel.id, workspaceId, panel.currentRevisionId],
    );
    if (!updated.rows[0]) throw new StorePanelConflictError("Panel was updated by another user");
    await client.query("COMMIT");

    return {
      id: panel.id,
      workspaceId,
      name,
      currentRevisionId: revision.id,
      currentRevision: revision,
      revisionCount: panel.currentRevisionNo + 1,
      createdAt: panel.createdAt,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}