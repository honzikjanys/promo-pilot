import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReferenceDataForm } from "@/app/stores/reference-data-form";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  chainInputSchema,
  ChainAccessError,
  createChain,
  createStore,
  listChains,
  listStores,
  storeInputSchema,
  WorkspaceAccessError,
  WorkspaceForbiddenError,
} from "@/lib/reference-data-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
let engine: PGlite;
let db: Database;
let userA: string;
let userB: string;
let reader: string;
let admin: string;
let workspaceA: string;
let workspaceB: string;
let chainA: string;
let chainB: string;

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
     VALUES ('ref-a@example.test', 'synthetic', 'Requester A'),
            ('ref-b@example.test', 'synthetic', 'Requester B'),
            ('ref-reader@example.test', 'synthetic', 'Reader A'),
            ('ref-admin@example.test', 'synthetic', 'Admin A')
     RETURNING id`,
  );
  [userA, userB, reader, admin] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Synthetic A'), ('Synthetic B') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'reference-a'), ($2, 'Workspace B', 'reference-b')
     RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspaceA, workspaceB] = workspaces.rows.map((workspace) => workspace.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'requester'), ($3, $4, 'requester'),
            ($5, $2, 'reader'), ($6, $2, 'client_admin')`,
    [userA, workspaceA, userB, workspaceB, reader, admin],
  );
  const chains = await engine.query<{ id: string }>(
    `INSERT INTO chains (workspace_id, chain_code, name)
     VALUES ($1, 'BIL', 'Billa'), ($2, 'TES', 'Tesco') RETURNING id`,
    [workspaceA, workspaceB],
  );
  [chainA, chainB] = chains.rows.map((chain) => chain.id);
});

afterEach(async () => {
  await engine.close();
});

describe("tenant-scoped reference data", () => {
  it("runs migrations 001 through 020 once without changing earlier migration history", async () => {
    const stageOne = await readFile(new URL("../migrations/001_stage1.sql", import.meta.url), "utf8");
    await applyMigrations(db, migrationDirectory);
    const records = await engine.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY name",
    );
    expect(records.rows.map((record) => record.name)).toEqual([
      "001_stage1.sql",
      "002_store_reference_data.sql",
      "003_store_panels.sql",
      "004_store_panel_sealing_upgrade.sql",
      "005_promotion_store_snapshots.sql",
      "006_questionnaires.sql",
      "007_promotion_questionnaire_snapshots.sql",
      "008_preserve_promotion_store_snapshots.sql",
      "009_client_approval_workflow.sql",
      "010_agency_acceptance.sql",
      "011_revision_operations.sql",
      "012_versioned_exports.sql",
      "013_status_imports.sql",
      "014_status_observation_corrections.sql",
      "015_status_import_profiles.sql",
      "016_revision_attachments.sql",
      "017_membership_chain_scopes.sql",
      "018_restrict_scoped_chain_deletion.sql",
      "019_reason_catalog_and_issues.sql",
      "020_issue_comments.sql",
      "021_promotion_store_comments.sql",
    ]);
    expect(await readFile(new URL("../migrations/001_stage1.sql", import.meta.url), "utf8")).toBe(stageOne);
    await expect(engine.query("SELECT id, workspace_id FROM stores")).resolves.toBeDefined();
    await expect(engine.query("SELECT id, workspace_id FROM store_panels")).resolves.toBeDefined();
  });

  it("round-trips store codes as text including leading zeroes", async () => {
    const input = storeInputSchema.parse({
      workspaceId: workspaceA,
      chainId: chainA,
      storeCode: "00123",
      name: "Prodejna Žižkov",
      street: "Česká",
      city: "České Budějovice",
    });
    await createStore(db, userA, input);
    await expect(listStores(db, userA, workspaceA)).resolves.toMatchObject([
      {
        storeCode: "00123",
        name: "Prodejna Žižkov",
        street: "Česká",
        city: "České Budějovice",
        chainCode: "BIL",
        chainName: "Billa",
      },
    ]);
  });

  it("rejects duplicate chain and store codes", async () => {
    const chain = chainInputSchema.parse({ workspaceId: workspaceA, code: "BIL", name: "Billa again" });
    await expect(createChain(db, userA, chain)).rejects.toMatchObject({ code: "23505" });
    const store = storeInputSchema.parse({
      workspaceId: workspaceA, chainId: chainA, storeCode: "00001", name: "První",
    });
    await createStore(db, userA, store);
    await expect(createStore(db, userA, store)).rejects.toMatchObject({ code: "23505" });
  });

  it("does not let a member list or create data in another workspace", async () => {
    await expect(listChains(db, userA, workspaceB)).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(createChain(db, userA, {
      workspaceId: workspaceB, code: "NOPE", name: "Not allowed",
    })).rejects.toBeInstanceOf(WorkspaceAccessError);
    await expect(createStore(db, userA, {
      workspaceId: workspaceB, chainId: chainB, storeCode: "007", name: "Not allowed",
      isActive: true, isServiceable: true,
    })).rejects.toBeInstanceOf(WorkspaceAccessError);
  });

  it("rejects cross-tenant chain associations in the service and database", async () => {
    await expect(createStore(db, userA, {
      workspaceId: workspaceA, chainId: chainB, storeCode: "002", name: "Cizí řetězec",
      isActive: true, isServiceable: true,
    })).rejects.toBeInstanceOf(ChainAccessError);
    await expect(engine.query(
      `INSERT INTO stores (workspace_id, chain_id, store_code, name)
       VALUES ($1, $2, '003', 'FK kontrola')`,
      [workspaceA, chainB],
    )).rejects.toThrow();
  });

  it("forbids readers while requester and client admin can create chains and stores", async () => {
    await expect(createChain(db, reader, {
      workspaceId: workspaceA, code: "READ", name: "Read only",
    })).rejects.toBeInstanceOf(WorkspaceForbiddenError);

    for (const userId of [userA, admin]) {
      const code = userId === userA ? "REQ" : "ADM";
      const chain = await createChain(db, userId, {
        workspaceId: workspaceA, code, name: `${code} chain`,
      });
      const store = await createStore(db, userId, {
        workspaceId: workspaceA,
        chainId: chain.id,
        storeCode: `${code}-001`,
        name: `${code} store`,
        isActive: true,
        isServiceable: true,
      });
      expect(store.chainId).toBe(chain.id);
    }
  });
});

describe("reference data form initial render", () => {
  it("shows server-provided chains and stores without a loading marker", () => {
    const markup = renderToStaticMarkup(createElement(ReferenceDataForm, {
      workspaces: [{ id: "workspace-1", name: "Workspace A", role: "requester" }],
      initialWorkspaceId: "workspace-1",
      initialChains: [{ id: "chain-1", code: "BIL", name: "Billa" }],
      initialStores: [{
        id: "store-1",
        chainId: "chain-1",
        chainCode: "BIL",
        chainName: "Billa",
        storeCode: "00123",
        name: "Prodejna Žižkov",
        street: "Česká",
        city: "Praha",
        isActive: true,
        isServiceable: true,
      }],
    }));

    expect(markup).toContain("Billa");
    expect(markup).toContain("Prodejna Žižkov");
    expect(markup).not.toContain("Načítám řetězce a prodejny");
  });
});