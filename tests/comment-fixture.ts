import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import { createPromotion } from "@/lib/promotion-service";
import { createChain, createStore } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";

export async function commentFixture() {
  const engine = new PGlite();
  const queryable: Queryable = {
    query: async <Row>(text: string, values: readonly unknown[] = []) => {
      if (!values.length && text.split(";").filter((statement) => statement.trim()).length > 1) {
        await engine.exec(text);
        return { rows: [] as Row[] };
      }
      return { rows: (await engine.query<Row>(text, [...values])).rows };
    },
  };
  const db: Database = { ...queryable, connect: async () => ({ query: queryable.query, release() {} }) };
  await applyMigrations(db, fileURLToPath(new URL("../migrations", import.meta.url)), migrationNames);
  const users = (await engine.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     SELECT 'comment-' || n || '@example.test', 'synthetic', 'Comment fixture'
       FROM generate_series(1,9) n RETURNING id`)).rows.map((row) => row.id);
  const [requester, reader, scoped, approver, admin, coordinator, unassigned, agencyAdmin, foreignUser] = users;
  const organization = (await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Synthetic comments') RETURNING id")).rows[0].id;
  const workspaces = (await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1,'Comments A','comments-a'),($1,'Comments B','comments-b') RETURNING id`, [organization])).rows;
  const [workspace, foreignWorkspace] = workspaces.map((row) => row.id);
  await engine.query(
    `INSERT INTO memberships (workspace_id, user_id, role, scope_mode)
     VALUES ($1,$2,'requester','WORKSPACE'),($1,$3,'reader','WORKSPACE'),
            ($1,$4,'requester','CHAINS'),($1,$5,'approver','WORKSPACE'),($1,$6,'client_admin','WORKSPACE'),
            ($7,$8,'requester','WORKSPACE')`,
    [workspace, requester, reader, scoped, approver, admin, foreignWorkspace, foreignUser]);
  await engine.query(
    `INSERT INTO agency_memberships (user_id, role)
     VALUES ($1,'agency_coordinator'),($2,'agency_coordinator'),($3,'agency_admin')`,
    [coordinator, unassigned, agencyAdmin]);
  await engine.query(
    `INSERT INTO agency_workspace_assignments (workspace_id, coordinator_user_id, assigned_by)
     VALUES ($1,$2,$3)`, [workspace, coordinator, agencyAdmin]);
  const chain = await createChain(db, requester, { workspaceId: workspace, code: "A", name: "Chain A" });
  const otherChain = await createChain(db, requester, { workspaceId: workspace, code: "B", name: "Chain B" });
  const store = await createStore(db, requester, {
    workspaceId: workspace, chainId: chain.id, storeCode: "001", name: "Store A", isActive: true, isServiceable: true,
  });
  const otherStore = await createStore(db, requester, {
    workspaceId: workspace, chainId: otherChain.id, storeCode: "001", name: "Store B", isActive: true, isServiceable: true,
  });
  const foreignChain = await createChain(db, foreignUser, { workspaceId: foreignWorkspace, code: "F", name: "Foreign" });
  const foreignStore = await createStore(db, foreignUser, {
    workspaceId: foreignWorkspace, chainId: foreignChain.id, storeCode: "001", name: "Foreign", isActive: true, isServiceable: true,
  });
  await engine.query(
    `INSERT INTO membership_chain_scopes (membership_id,workspace_id,chain_id)
     SELECT id,$1,$2 FROM memberships WHERE user_id = $3`, [workspace, chain.id, scoped]);
  async function promotion(code: string, storeIds: string[]) {
    const panel = storeIds.length ? await createStorePanel(db, requester, {
      workspaceId: workspace, name: code, storeIds, acknowledgeUnserviceable: false,
    }) : null;
    return createPromotion(db, requester, {
      workspaceId: workspace, code, title: code, productName: "Synthetic", type: "CDU",
      startDate: "2026-10-01", endDate: "2026-10-31",
      panelRevisionId: panel?.currentRevisionId, acknowledgeUnserviceable: false,
      questionnaire: { mode: "NONE" },
    });
  }
  const single = await promotion("SINGLE", [store.id]);
  const mixed = await promotion("MIXED", [store.id, otherStore.id]);
  const empty = await promotion("EMPTY", []);
  return {
    engine, db, workspace, foreignWorkspace, requester, reader, scoped, approver, admin, coordinator,
    unassigned, agencyAdmin, foreignUser, chain, otherChain, store, otherStore, foreignStore, single, mixed, empty,
  };
}
