import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";

export const chainInputSchema = z.object({
  workspaceId: z.uuid(),
  code: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
});

export const storeInputSchema = z.object({
  workspaceId: z.uuid(),
  chainId: z.uuid(),
  storeCode: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  street: z.string().trim().max(300).optional(),
  city: z.string().trim().max(200).optional(),
  isActive: z.boolean().default(true),
  isServiceable: z.boolean().default(true),
});

export type ChainInput = z.infer<typeof chainInputSchema>;
export type StoreInput = z.infer<typeof storeInputSchema>;

export interface Chain {
  id: string;
  workspaceId: string;
  code: string;
  name: string;
  createdAt: Date;
}

export interface Store {
  id: string;
  workspaceId: string;
  chainId: string;
  chainCode: string;
  chainName: string;
  storeCode: string;
  name: string;
  street: string | null;
  city: string | null;
  isActive: boolean;
  isServiceable: boolean;
  createdAt: Date;
}

export class WorkspaceAccessError extends Error {}
export class WorkspaceForbiddenError extends Error {}
export class ChainAccessError extends Error {}

interface AuthorizedWorkspace {
  id: string;
  role: "client_admin" | "requester" | "reader" | "approver";
}

async function requireWorkspaceAccess(
  db: Queryable,
  userId: string,
  workspaceId: string,
  lockMembership = false,
): Promise<AuthorizedWorkspace> {
  const result = await db.query<AuthorizedWorkspace>(
    `SELECT workspace_id AS id, role
       FROM memberships
      WHERE user_id = $1 AND workspace_id = $2
      ${lockMembership ? "FOR SHARE" : ""}`,
    [userId, workspaceId],
  );
  const workspace = result.rows[0];
  if (!workspace) throw new WorkspaceAccessError("Workspace access denied");
  return workspace;
}

export async function listChains(
  db: Queryable,
  userId: string,
  workspaceId: string,
): Promise<Chain[]> {
  await requireWorkspaceAccess(db, userId, workspaceId);
  const result = await db.query<Chain>(
    `SELECT id, workspace_id AS "workspaceId", chain_code AS code, name,
            created_at AS "createdAt"
       FROM chains
      WHERE workspace_id = $1
      ORDER BY chain_code, id`,
    [workspaceId],
  );
  return result.rows;
}

export async function listStores(
  db: Queryable,
  userId: string,
  workspaceId: string,
): Promise<Store[]> {
  await requireWorkspaceAccess(db, userId, workspaceId);
  const result = await db.query<Store>(
    `SELECT s.id, s.workspace_id AS "workspaceId", s.chain_id AS "chainId",
            c.chain_code AS "chainCode", c.name AS "chainName",
            s.store_code AS "storeCode", s.name, s.street, s.city,
            s.is_active AS "isActive", s.is_serviceable AS "isServiceable",
            s.created_at AS "createdAt"
       FROM stores s
       JOIN chains c ON c.id = s.chain_id AND c.workspace_id = s.workspace_id
      WHERE s.workspace_id = $1
      ORDER BY c.chain_code, s.store_code, s.id`,
    [workspaceId],
  );
  return result.rows;
}

export async function createChain(
  db: Database,
  userId: string,
  input: ChainInput,
): Promise<Chain> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspace = await requireWorkspaceAccess(client, userId, input.workspaceId, true);
    if (workspace.role === "reader" || workspace.role === "approver") {
      throw new WorkspaceForbiddenError("Workspace is read-only");
    }
    const result = await client.query<Chain>(
      `INSERT INTO chains (workspace_id, chain_code, name)
       VALUES ($1, $2, $3)
       RETURNING id, workspace_id AS "workspaceId", chain_code AS code, name,
                 created_at AS "createdAt"`,
      [workspace.id, input.code, input.name],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function createStore(
  db: Database,
  userId: string,
  input: StoreInput,
): Promise<Store> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspace = await requireWorkspaceAccess(client, userId, input.workspaceId, true);
    if (workspace.role === "reader" || workspace.role === "approver") {
      throw new WorkspaceForbiddenError("Workspace is read-only");
    }
    const chain = await client.query<{ id: string }>(
      `SELECT id FROM chains WHERE id = $1 AND workspace_id = $2 FOR SHARE`,
      [input.chainId, workspace.id],
    );
    if (!chain.rows[0]) throw new ChainAccessError("Chain access denied");

    let result;
    try {
      result = await client.query<Store>(
        `INSERT INTO stores
           (workspace_id, chain_id, store_code, name, street, city, is_active, is_serviceable)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, workspace_id AS "workspaceId", chain_id AS "chainId",
                   store_code AS "storeCode", name, street, city,
                   is_active AS "isActive", is_serviceable AS "isServiceable",
                   created_at AS "createdAt"`,
        [workspace.id, input.chainId, input.storeCode, input.name, input.street || null,
          input.city || null, input.isActive, input.isServiceable],
      );
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new ChainAccessError("Chain access denied");
      throw error;
    }

    const joined = await client.query<Pick<Store, "chainCode" | "chainName">>(
      `SELECT chain_code AS "chainCode", name AS "chainName"
         FROM chains WHERE id = $1 AND workspace_id = $2`,
      [input.chainId, workspace.id],
    );
    await client.query("COMMIT");
    return { ...result.rows[0], ...joined.rows[0] };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function isForeignKeyViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23503";
}