import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import { createPromotion } from "@/lib/promotion-service";
import { createChain, createStore } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import {
  addObservationReasons, commandIssue, createIssue, getIssueTimeline, getReasonCatalog,
  IssueConflict, IssueForbidden, IssueInputError, IssueNotFound, listAgencyIssues, listIssues,
} from "@/lib/issue-service";

let engine: PGlite;
let db: Database;
let workspace: string, foreignWorkspace: string, requester: string, scopedReader: string, deniedReader: string;
let approver: string, clientAdmin: string, deniedRequester: string;
let agencyAdmin: string, coordinator: string, unassignedCoordinator: string, foreignReader: string;
let promotion: { id: string; revisionId: string }, observationId: string;
let catalogVersionId: string;

beforeEach(async () => {
  engine = new PGlite();
  const queryable: Queryable = {
    query: async <Row>(text: string, values: readonly unknown[] = []) => {
      if (!values.length && text.split(";").filter((statement) => statement.trim()).length > 1) {
        await engine.exec(text);
        return { rows: [] as Row[] };
      }
      return { rows: (await engine.query<Row>(text, [...values])).rows };
    },
  };
  db = { ...queryable, connect: async () => ({ query: queryable.query, release: () => undefined }) };
  const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
  await applyMigrations(db, migrations, migrationNames.filter((name) => name < "020"));
  await applyMigrations(db, migrations, ["019_reason_catalog_and_issues.sql"]);

  const users = await engine.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     SELECT 'issue-' || n || '@example.test', 'synthetic', 'Issue test' FROM generate_series(1,10) n RETURNING id`);
  [requester, scopedReader, deniedReader, agencyAdmin, coordinator, unassignedCoordinator, foreignReader,
    approver, clientAdmin, deniedRequester] = users.rows.map((row) => row.id);
  const organization = (await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Issue test organization') RETURNING id")).rows[0];
  workspace = (await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Issue test workspace', 'issue-test') RETURNING id`, [organization.id])).rows[0].id;
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role, scope_mode)
     VALUES ($1,$4,'requester','WORKSPACE'),($2,$4,'reader','CHAINS'),($3,$4,'reader','CHAINS'),
            ($5,$4,'approver','WORKSPACE'),($6,$4,'client_admin','WORKSPACE'),($7,$4,'requester','CHAINS')`,
    [requester, scopedReader, deniedReader, workspace, approver, clientAdmin, deniedRequester]);
  const foreignOrganization = (await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Foreign issue organization') RETURNING id")).rows[0].id;
  foreignWorkspace = (await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Foreign issue workspace', 'foreign-issue-test') RETURNING id`,
    [foreignOrganization])).rows[0].id;
  await engine.query(
    "INSERT INTO memberships (user_id, workspace_id, role) VALUES ($1,$2,'reader')",
    [foreignReader, foreignWorkspace]);
  await engine.query(
    `INSERT INTO agency_memberships (user_id, role)
     VALUES ($1,'agency_admin'),($2,'agency_coordinator'),($3,'agency_coordinator')`,
    [agencyAdmin, coordinator, unassignedCoordinator]);
  await engine.query(
    `INSERT INTO agency_workspace_assignments (workspace_id, coordinator_user_id, assigned_by)
     VALUES ($1,$2,$3)`, [workspace, coordinator, agencyAdmin]);
  const chain = (await createChain(db, requester, { workspaceId: workspace, code: "ISS", name: "Issue chain" })).id;
  await engine.query(
    `INSERT INTO membership_chain_scopes (membership_id, workspace_id, chain_id)
     SELECT id, $2, $3 FROM memberships WHERE user_id = $1`, [scopedReader, workspace, chain]);
  const store = await createStore(db, requester, {
    workspaceId: workspace, chainId: chain, storeCode: "001", name: "Issue store", city: "Praha",
    isActive: true, isServiceable: true,
  });
  const panel = await createStorePanel(db, requester, {
    workspaceId: workspace, name: "Issue panel", storeIds: [store.id], acknowledgeUnserviceable: false,
  });
  promotion = await createPromotion(db, requester, {
    workspaceId: workspace, code: "ISS-1", title: "Issue promotion", productName: "Synthetic",
    type: "CDU", startDate: "2026-10-01", endDate: "2026-10-31",
    panelRevisionId: panel.currentRevisionId, acknowledgeUnserviceable: false,
    questionnaire: { mode: "NONE" },
  });
  catalogVersionId = (await getReasonCatalog(db))!.catalogVersionId;
  await engine.query("BEGIN");
  const batch = (await engine.query<{ id: string; receivedAt: Date }>(
    `INSERT INTO status_import_batches
       (workspace_id, created_by, source_system, mapping_snapshot, mapping_version, parsing_snapshot,
        file_sha256, received_at)
     VALUES ($1,$2,'synthetic','{}',1,'{}',repeat('a',64),now())
     RETURNING id, received_at AS "receivedAt"`,
    [workspace, requester])).rows[0];
  const batchId = batch.id;
  await engine.query(
    `INSERT INTO status_import_rows (batch_id, workspace_id, row_no, feedback)
     VALUES ($1,$2,2,'{}')`, [batchId, workspace]);
  await engine.query("UPDATE status_import_batches SET sealed = true WHERE id = $1", [batchId]);
  observationId = (await engine.query<{ id: string }>(
    `INSERT INTO status_observations
       (workspace_id, promotion_id, revision_id, store_id, batch_id, row_no,
        source_system, content_hash, dedup_key, source_status, status, observed_at,
        observed_date, time_precision, original_time, original_timezone, revision_known,
        reason_code, reason_text, received_at)
     VALUES ($1,$2,$3,$4,$5,2,'synthetic',repeat('b',64),'observation-1','ISSUE','ISSUE',
        '2026-10-12T10:00:00Z','2026-10-12','TIMESTAMP','2026-10-12T11:00:00+01:00',
        '+01:00',true,'legacy_free_text','Původní volný text z importu',$6) RETURNING id`,
    [workspace, promotion.id, promotion.revisionId, store.id, batchId, batch.receivedAt])).rows[0].id;
  await engine.query(
    `UPDATE status_import_batches SET status='COMMITTED', version=2, committed_at=now(),
       committed_by=$2, commit_key=gen_random_uuid(), inserted_count=1 WHERE id=$1`,
    [batchId, requester]);
  await engine.query("COMMIT");
});

afterEach(async () => { await engine.close(); });

it("upgrades existing issue events from 019 without changing data or immutability", async () => {
  const issue = await createIssue(db, requester, promotion.id, { observationId });
  await commandIssue(db, requester, issue.issueId, 1, { type: "action_taken", text: "Původní auditní událost." });
  const before = await getIssueTimeline(db, requester, issue.issueId);
  const directory = fileURLToPath(new URL("../migrations", import.meta.url));
  await applyMigrations(db, directory, ["020_issue_comments.sql"]);
  await applyMigrations(db, directory, ["020_issue_comments.sql"]);
  expect(await getIssueTimeline(db, requester, issue.issueId)).toEqual(before);
  await commandIssue(db, requester, issue.issueId, 2, { type: "comment", text: "Nový komentář." });
  expect((await getIssueTimeline(db, requester, issue.issueId)).events.map((event) => event.eventType))
    .toEqual(["CREATED", "ACTION_TAKEN", "COMMENT_ADDED"]);
  await expect(engine.query("DELETE FROM issue_events WHERE issue_id=$1", [issue.issueId])).rejects.toThrow("append-only");
  await expect(engine.query("UPDATE issue_events SET payload='{}' WHERE issue_id=$1", [issue.issueId])).rejects.toThrow("append-only");
});

describe("versioned reasons and issue lifecycle", () => {
  beforeEach(async () => {
    await applyMigrations(db, fileURLToPath(new URL("../migrations", import.meta.url)), ["020_issue_comments.sql"]);
  });
  it("enforces comment visibility, role, scope, version and immutable audit", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    for (const command of [
      { type: "comment", text: "123456789" },
      { type: "comment", text: " ".repeat(20) },
      { type: "comment", text: "x".repeat(2001) },
      { type: "comment", text: "Dostatečný text.", extra: true },
      { type: "comment", text: "Dostatečný text.", visibility: "OTHER" },
    ]) await expect(commandIssue(db, requester, issue.issueId, 1, command)).rejects.toBeInstanceOf(IssueInputError);
    for (const actor of [scopedReader, approver]) {
      await expect(commandIssue(db, actor, issue.issueId, 1, { type: "comment", text: "Dostatečný text." }))
        .rejects.toBeInstanceOf(IssueForbidden);
    }
    for (const actor of [deniedRequester, foreignReader, agencyAdmin, unassignedCoordinator]) {
      await expect(commandIssue(db, actor, issue.issueId, 1, { type: "comment", text: "Dostatečný text." }))
        .rejects.toBeInstanceOf(IssueNotFound);
    }
    await expect(commandIssue(db, requester, issue.issueId, 1, {
      type: "comment", text: "Klient nesmí interní.", visibility: "AGENCY_INTERNAL",
    })).rejects.toBeInstanceOf(IssueForbidden);
    await commandIssue(db, coordinator, issue.issueId, 1, {
      type: "comment", text: "  interní tajný komentář  ", visibility: "AGENCY_INTERNAL",
    });
    const internal = (await getIssueTimeline(db, coordinator, issue.issueId)).events[1];
    expect(internal).toMatchObject({ eventType: "COMMENT_ADDED", actorId: coordinator, actorKind: "AGENCY",
      visibility: "AGENCY_INTERNAL", payload: { text: "interní tajný komentář" }, version: 2 });
    expect(internal.occurredAt).toBeInstanceOf(Date);
    const before = await getIssueTimeline(db, requester, issue.issueId);
    expect(before.issue.version).toBe(1);
    expect(before.events.map((event) => event.version)).toEqual([1]);
    expect(JSON.stringify(before)).not.toContain(internal.id);
    expect(JSON.stringify(before)).not.toContain("interní tajný komentář");
    await commandIssue(db, requester, issue.issueId, 1, { type: "comment", text: "  veřejný komentář klienta  " });
    await commandIssue(db, clientAdmin, issue.issueId, 2, { type: "comment", text: "1234567890" });
    await commandIssue(db, coordinator, issue.issueId, 4, {
      type: "comment", text: "x".repeat(2000), visibility: "CLIENT",
    });
    await expect(commandIssue(db, requester, issue.issueId, 2, { type: "comment", text: "Zastaralý komentář." }))
      .rejects.toBeInstanceOf(IssueConflict);
    await expect(commandIssue(db, coordinator, issue.issueId, 4, { type: "comment", text: "Zastaralý komentář." }))
      .rejects.toBeInstanceOf(IssueConflict);
    const client = await getIssueTimeline(db, scopedReader, issue.issueId);
    const agency = await getIssueTimeline(db, coordinator, issue.issueId);
    expect(client.issue.version).toBe(4);
    expect(client.events.map((event) => event.version)).toEqual([1, 2, 3, 4]);
    expect(client.events[1]).toMatchObject({ eventType: "COMMENT_ADDED", actorId: requester,
      actorKind: "CLIENT", visibility: "CLIENT", payload: { text: "veřejný komentář klienta" } });
    expect(agency.events.map((event) => event.version)).toEqual([1, 2, 3, 4, 5]);
    expect(agency.events[2].id).toBe(client.events[1].id);
    expect(JSON.stringify(client)).not.toContain(internal.id);
    await expect(engine.query("UPDATE issue_events SET visibility='CLIENT' WHERE id=$1", [internal.id])).rejects.toThrow("append-only");
    await expect(engine.query("UPDATE issue_events SET payload='{}' WHERE id=$1", [internal.id])).rejects.toThrow("append-only");
    await expect(engine.query("DELETE FROM issue_events WHERE id=$1", [internal.id])).rejects.toThrow("append-only");
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id=$1", [coordinator]);
    await expect(commandIssue(db, coordinator, issue.issueId, 5, { type: "comment", text: "Přístup byl odebrán." }))
      .rejects.toBeInstanceOf(IssueNotFound);
  });
  it("lists only exactly assigned agency workspaces, denies other roles and rechecks assignment", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    expect(await listAgencyIssues(db, coordinator)).toMatchObject({
      page: 1, hasMore: false, issues: [{ issueId: issue.issueId, workspaceName: "Issue test workspace",
        promotionCode: "ISS-1", promotionTitle: "Issue promotion", storeCode: "001", status: "OPEN", version: 1 }],
    });

    expect((await listAgencyIssues(db, unassignedCoordinator)).issues).toEqual([]);
    await expect(listAgencyIssues(db, agencyAdmin)).rejects.toBeInstanceOf(IssueForbidden);
    await expect(listAgencyIssues(db, requester)).rejects.toBeInstanceOf(IssueForbidden);
    await expect(listAgencyIssues(db, coordinator, 0)).rejects.toBeInstanceOf(IssueInputError);
    await expect(listAgencyIssues(db, coordinator, 1001)).rejects.toBeInstanceOf(IssueInputError);
    expect((await listAgencyIssues(db, coordinator, 2)).issues).toEqual([]);
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id=$1", [coordinator]);
    expect((await listAgencyIssues(db, coordinator)).issues).toEqual([]);
    await expect(getIssueTimeline(db, coordinator, issue.issueId)).rejects.toBeInstanceOf(IssueNotFound);
  });

  it("combines multiple assigned workspaces without exposing an unassigned workspace", async () => {
    const first = await createIssue(db, requester, promotion.id, { observationId });
    await engine.query("INSERT INTO memberships (user_id,workspace_id,role,scope_mode) VALUES ($1,$2,'requester','WORKSPACE')", [requester, foreignWorkspace]);
    const chain = await createChain(db, requester, { workspaceId: foreignWorkspace, code: "FOREIGN", name: "Foreign chain" });
    const store = await createStore(db, requester, { workspaceId: foreignWorkspace, chainId: chain.id,
      storeCode: "002", name: "Foreign store", city: "Brno", isActive: true, isServiceable: true });
    const panel = await createStorePanel(db, requester, { workspaceId: foreignWorkspace, name: "Foreign panel",
      storeIds: [store.id], acknowledgeUnserviceable: false });
    const secondPromotion = await createPromotion(db, requester, { workspaceId: foreignWorkspace, code: "FOREIGN-1",
      title: "Foreign promotion", productName: "Synthetic", type: "CDU", startDate: "2026-10-01",
      endDate: "2026-10-31", panelRevisionId: panel.currentRevisionId, acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" } });
    await engine.query("BEGIN");
    const batch = (await engine.query<{ id: string; receivedAt: Date }>(
      `INSERT INTO status_import_batches (workspace_id,created_by,source_system,mapping_snapshot,mapping_version,parsing_snapshot,file_sha256,received_at)
       VALUES ($1,$2,'synthetic','{}',1,'{}',repeat('c',64),now()) RETURNING id, received_at AS "receivedAt"`,
      [foreignWorkspace, requester])).rows[0];
    await engine.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')", [batch.id, foreignWorkspace]);
    await engine.query("UPDATE status_import_batches SET sealed=true WHERE id=$1", [batch.id]);
    const observation = (await engine.query<{ id: string }>(
      `INSERT INTO status_observations
       (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,content_hash,dedup_key,source_status,status,
        observed_at,observed_date,time_precision,original_time,original_timezone,revision_known,received_at)
       VALUES ($1,$2,$3,$4,$5,2,'synthetic',repeat('d',64),'foreign-1','ISSUE','ISSUE',
        '2026-10-12T10:00:00Z','2026-10-12','TIMESTAMP','2026-10-12T11:00:00+01:00','+01:00',true,$6) RETURNING id`,
      [foreignWorkspace, secondPromotion.id, secondPromotion.revisionId, store.id, batch.id, batch.receivedAt])).rows[0];
    await engine.query(`UPDATE status_import_batches SET status='COMMITTED',version=2,committed_at=now(),
      committed_by=$2,commit_key=gen_random_uuid(),inserted_count=1 WHERE id=$1`, [batch.id, requester]);
    await engine.query("COMMIT");
    const second = await createIssue(db, requester, secondPromotion.id, { observationId: observation.id });
    expect((await listAgencyIssues(db, coordinator)).issues.map((item) => item.issueId)).toEqual([first.issueId]);
    expect(JSON.stringify(await listAgencyIssues(db, coordinator))).not.toContain("Foreign");
    await engine.query(`INSERT INTO agency_workspace_assignments (workspace_id,coordinator_user_id,assigned_by)
      VALUES ($1,$2,$3)`, [foreignWorkspace, coordinator, agencyAdmin]);
    expect((await listAgencyIssues(db, coordinator)).issues.map((item) => item.issueId).sort())
      .toEqual([first.issueId, second.issueId].sort());
    await engine.query("DELETE FROM agency_workspace_assignments WHERE workspace_id=$1 AND coordinator_user_id=$2", [workspace, coordinator]);
    expect((await listAgencyIssues(db, coordinator)).issues.map((item) => item.issueId)).toEqual([second.issueId]);
  });
  it("reapplies migration safely and never rewrites a published catalog version", async () => {
    const directory = fileURLToPath(new URL("../migrations", import.meta.url));
    await applyMigrations(db, directory, ["019_reason_catalog_and_issues.sql"]);
    expect(await engine.query("SELECT version FROM observation_reason_catalog_versions")).toMatchObject({
      rows: [{ version: 1 }],
    });
    const old = await getReasonCatalog(db);
    expect(old?.entries).toHaveLength(8);
    expect(old?.label).toContain("čeká");
    expect(old?.entries.every((entry) => entry.provisional)).toBe(true);
    await expect(engine.query(
      "UPDATE observation_reason_catalog_entries SET label='přepsáno' WHERE catalog_version_id=$1 AND code='unknown'",
      [old!.catalogVersionId],
    )).rejects.toThrow("published reason catalog entries are immutable");
    await expect(engine.query(
      "UPDATE observation_reason_catalog_versions SET label='přepsáno' WHERE id=$1",
      [old!.catalogVersionId],
    )).rejects.toThrow("published reason catalog versions are immutable");

    const nextVersion = (await engine.query<{ id: string }>(
      `INSERT INTO observation_reason_catalog_versions (version, label)
       VALUES (2, 'Verze 2 — čeká na potvrzení') RETURNING id`)).rows[0].id;
    await engine.query(
      `INSERT INTO observation_reason_catalog_entries (catalog_version_id, code, label)
       VALUES ($1,'unknown','Nové znění — stále nepotvrzeno')`, [nextVersion]);
    await engine.query(
      "UPDATE observation_reason_catalog_versions SET status='PUBLISHED',published_at=now() WHERE id=$1",
      [nextVersion]);
    expect(await engine.query<{ label: string }>(
      `SELECT label FROM observation_reason_catalog_entries
        WHERE catalog_version_id=$1 AND code='unknown'`, [old!.catalogVersionId],
    )).toMatchObject({ rows: [{ label: expect.stringContaining("Neznámé") }] });
  });

  it("checks missing parents and guards insert, update and delete after publication", async () => {
    const absent = "00000000-0000-4000-8000-000000000001";
    await expect(engine.query(
      "INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label) VALUES ($1,'x','X')", [absent],
    )).rejects.toThrow("reason catalog version does not exist");
    const version = (await engine.query<{ id: string }>(
      "INSERT INTO observation_reason_catalog_versions (version,label) VALUES (2,'Draft') RETURNING id",
    )).rows[0].id;
    await engine.query("INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label) VALUES ($1,'x','X')", [version]);
    await engine.query("UPDATE observation_reason_catalog_entries SET label='Y' WHERE catalog_version_id=$1", [version]);
    await expect(engine.query("UPDATE observation_reason_catalog_entries SET catalog_version_id=$2 WHERE catalog_version_id=$1",
      [version, catalogVersionId])).rejects.toThrow("cannot change version");
    await engine.query("UPDATE observation_reason_catalog_versions SET status='PUBLISHED',published_at=now() WHERE id=$1", [version]);
    await expect(engine.query("INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label) VALUES ($1,'y','Y')", [version]))
      .rejects.toThrow("published reason catalog entries are immutable");
    await expect(engine.query("DELETE FROM observation_reason_catalog_entries WHERE catalog_version_id=$1", [version]))
      .rejects.toThrow("published reason catalog entries are immutable");
  });

  it("requires a writer role as well as scope for every client mutation", async () => {
    const reasons = { catalogVersionId, codes: ["unknown"] };
    for (const actor of [scopedReader, approver]) {
      await expect(addObservationReasons(db, actor, observationId, reasons)).rejects.toBeInstanceOf(IssueForbidden);
      await expect(createIssue(db, actor, promotion.id, { observationId })).rejects.toBeInstanceOf(IssueForbidden);
    }
    for (const actor of [deniedReader, deniedRequester, foreignReader, unassignedCoordinator, agencyAdmin]) {
      await expect(addObservationReasons(db, actor, observationId, reasons)).rejects.toBeInstanceOf(IssueNotFound);
      await expect(createIssue(db, actor, promotion.id, { observationId })).rejects.toBeInstanceOf(IssueNotFound);
    }
    await addObservationReasons(db, coordinator, observationId, reasons);
    const issue = await createIssue(db, clientAdmin, promotion.id, { observationId });
    for (const actor of [scopedReader, approver]) {
      for (const type of ["action_taken", "proposed_solution"]) {
        await expect(commandIssue(db, actor, issue.issueId, 1, { type, text: "Dostatečně dlouhý text." }))
          .rejects.toBeInstanceOf(IssueForbidden);
      }
    }
    await expect(commandIssue(db, deniedRequester, issue.issueId, 1, {
      type: "action_taken", text: "Dostatečně dlouhý text.",
    })).rejects.toBeInstanceOf(IssueNotFound);
    await commandIssue(db, requester, issue.issueId, 1, { type: "action_taken", text: "Klientský kontext pozorování." });
    await commandIssue(db, clientAdmin, issue.issueId, 2, { type: "proposed_solution", text: "Klientský návrh řešení." });
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id=$1 AND workspace_id=$2", [coordinator, workspace]);
    await expect(commandIssue(db, coordinator, issue.issueId, 3, {
      type: "action_taken", text: "Agentura již nemá přístup.",
    })).rejects.toBeInstanceOf(IssueNotFound);
  });

  it("allows a scoped requester and an assigned coordinator, but rechecks membership changes", async () => {
    await engine.query(
      `INSERT INTO membership_chain_scopes (membership_id,workspace_id,chain_id)
       SELECT member.id, member.workspace_id, snapshot.chain_id
         FROM memberships member JOIN promotion_revision_stores snapshot
           ON snapshot.workspace_id=member.workspace_id AND snapshot.promotion_revision_id=$2
        WHERE member.user_id=$1`, [deniedRequester, promotion.revisionId]);
    await addObservationReasons(db, deniedRequester, observationId, { catalogVersionId, codes: ["other"] });
    const issue = await createIssue(db, coordinator, promotion.id, { observationId });
    await commandIssue(db, deniedRequester, issue.issueId, 1, {
      type: "action_taken", text: "Zadavatel doplnil kontext.",
    });
    await engine.query("UPDATE memberships SET role='reader' WHERE user_id=$1 AND workspace_id=$2",
      [deniedRequester, workspace]);
    await expect(commandIssue(db, deniedRequester, issue.issueId, 2, {
      type: "action_taken", text: "Po odebrání role nelze zapisovat.",
    })).rejects.toBeInstanceOf(IssueForbidden);
    await commandIssue(db, coordinator, issue.issueId, 2, { type: "transition", status: "IN_PROGRESS", visibility: "CLIENT" });
  });

  it("rejects internal status transitions and hides internal event payloads from clients", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    await expect(commandIssue(db, coordinator, issue.issueId, 1, {
      type: "transition", status: "IN_PROGRESS", visibility: "AGENCY_INTERNAL",
    })).rejects.toBeInstanceOf(IssueInputError);
    const before = await getIssueTimeline(db, scopedReader, issue.issueId);
    expect(before.issue).toMatchObject({ status: "OPEN", version: 1, resolvedAt: null, verifiedAt: null });
    await expect(engine.query(
      `INSERT INTO issue_events (issue_id,workspace_id,promotion_id,revision_id,store_id,observation_id,
         version,event_type,actor_id,actor_kind,visibility)
       VALUES ($1,$2,$3,$4,$5,$6,99,'STATUS_CHANGED',$7,'AGENCY','AGENCY_INTERNAL')`,
      [issue.issueId, workspace, promotion.id, promotion.revisionId, issue.storeId, observationId, coordinator],
    )).rejects.toThrow("check constraint");
    await commandIssue(db, coordinator, issue.issueId, 1, {
      type: "action_taken", text: "Interní důvěrná poznámka.", visibility: "AGENCY_INTERNAL",
    });
    await commandIssue(db, coordinator, issue.issueId, 2, {
      type: "proposed_solution", text: "Interní návrh nápravy.", visibility: "AGENCY_INTERNAL",
    });
    const client = await getIssueTimeline(db, scopedReader, issue.issueId);
    const agency = await getIssueTimeline(db, coordinator, issue.issueId);
    expect(client.issue).toEqual(before.issue);
    expect(client.events).toEqual(before.events);
    expect(JSON.stringify(client)).not.toContain("Interní");
    expect(agency.events).toHaveLength(3);
    expect((await listIssues(db, scopedReader, promotion.id)).issues[0]).toMatchObject({
      status: "OPEN", version: 1, resolvedAt: null, verifiedAt: null,
    });
    await commandIssue(db, requester, issue.issueId, 1, {
      type: "action_taken", text: "Veřejná klientská poznámka.",
    });
    await expect(commandIssue(db, requester, issue.issueId, 1, {
      type: "action_taken", text: "Zastaralá klientská poznámka.",
    })).rejects.toBeInstanceOf(IssueConflict);
    await expect(commandIssue(db, coordinator, issue.issueId, 3, {
      type: "action_taken", text: "Zastaralá agenturní poznámka.",
    })).rejects.toBeInstanceOf(IssueConflict);

    // A transaction-start timestamp can precede earlier committed events.
    await engine.query("BEGIN");
    await engine.query("UPDATE issues SET version=5, client_version=3 WHERE id=$1", [issue.issueId]);
    await engine.query(
      `INSERT INTO issue_events (issue_id,workspace_id,promotion_id,revision_id,store_id,observation_id,
         version,event_type,actor_id,actor_kind,visibility,occurred_at,payload)
       VALUES ($1,$2,$3,$4,$5,$6,5,'ACTION_TAKEN',$7,'CLIENT','CLIENT','2000-01-01T00:00:00Z','{}')`,
      [issue.issueId, workspace, promotion.id, promotion.revisionId, issue.storeId, observationId, requester],
    );
    await engine.query("COMMIT");
    const clientAfter = await getIssueTimeline(db, scopedReader, issue.issueId);
    const agencyAfter = await getIssueTimeline(db, coordinator, issue.issueId);
    expect(clientAfter.issue.version).toBe(3);
    expect(clientAfter.events.map((event) => event.version)).toEqual([1, 2, 3]);
    expect(agencyAfter.events.map((event) => event.version)).toEqual([1, 2, 3, 4, 5]);
    expect(clientAfter.events.at(-1)?.occurredAt).toEqual(new Date("2000-01-01T00:00:00Z"));
    expect((await listIssues(db, scopedReader, promotion.id)).issues[0].version).toBe(3);
  });

  it("stores several explicit reasons without multiplying observations or changing legacy text", async () => {
    const input = {
      catalogVersionId,
      codes: ["shortage_of_goods", "damaged_display"],
    };
    await addObservationReasons(db, requester, observationId, input);
    await addObservationReasons(db, requester, observationId, input);
    const reasons = await engine.query<{ code: string; labelSnapshot: string }>(
      `SELECT reason_code AS code, label_snapshot AS "labelSnapshot"
         FROM status_observation_reasons WHERE observation_id=$1 ORDER BY reason_code`, [observationId]);
    expect(reasons.rows).toHaveLength(2);
    expect(reasons.rows.every((row) => row.labelSnapshot.includes("provizorní"))).toBe(true);
    expect(await engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM status_observations WHERE id=$1", [observationId],
    )).toMatchObject({ rows: [{ count: 1 }] });
    expect(await engine.query<{ reasonCode: string; reasonText: string }>(
      `SELECT reason_code AS "reasonCode", reason_text AS "reasonText"
         FROM status_observations WHERE id=$1`, [observationId],
    )).toMatchObject({ rows: [{ reasonCode: "legacy_free_text", reasonText: "Původní volný text z importu" }] });
    await expect(addObservationReasons(db, requester, observationId, {
      catalogVersionId, codes: ["legacy_free_text"],
    })).rejects.toBeInstanceOf(IssueInputError);
    await expect(addObservationReasons(db, requester, observationId, {
      catalogVersionId, codes: ["unknown", "unknown"],
    })).rejects.toBeInstanceOf(IssueInputError);
  });

  it("enforces issue uniqueness, observation identity, workspace and exact frozen chain scope", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    expect(issue.status).toBe("OPEN");
    expect(issue.observedDate).toBe("2026-10-12");
    await expect(createIssue(db, requester, promotion.id, {
      observationId, workspaceId: workspace, revisionId: promotion.revisionId, storeId: issue.storeId,
    })).rejects.toBeInstanceOf(IssueInputError);
    await expect(createIssue(db, requester, promotion.id, { observationId })).rejects.toBeInstanceOf(IssueConflict);
    await expect(createIssue(db, requester, promotion.id, { observationId: "00000000-0000-4000-8000-000000000001" }))
      .rejects.toBeInstanceOf(IssueNotFound);
    await expect(createIssue(db, deniedReader, promotion.id, { observationId })).rejects.toBeInstanceOf(IssueNotFound);
    expect((await listIssues(db, scopedReader, promotion.id)).issues).toHaveLength(1);
    await expect(getIssueTimeline(db, deniedReader, issue.issueId!)).rejects.toBeInstanceOf(IssueNotFound);
    await expect(getIssueTimeline(db, unassignedCoordinator, issue.issueId!)).rejects.toBeInstanceOf(IssueNotFound);
    await expect(getIssueTimeline(db, foreignReader, issue.issueId!)).rejects.toBeInstanceOf(IssueNotFound);
    expect((await listIssues(db, foreignReader, promotion.id)).issues).toHaveLength(0);
    expect((await getIssueTimeline(db, coordinator, issue.issueId!)).issue.issueId).toBe(issue.issueId);
    await expect(engine.query(
      `INSERT INTO issues (workspace_id,promotion_id,revision_id,store_id,observation_id,created_by,observed_date,time_precision)
       VALUES ($1,$2,$3,$4,$5,$6,'2026-10-12','DATE')`,
      [workspace, promotion.id, promotion.revisionId, issue.storeId, observationId, requester],
    )).rejects.toThrow();
    await expect(engine.query(
      `INSERT INTO issue_events
         (issue_id,workspace_id,promotion_id,revision_id,store_id,observation_id,
          version,event_type,actor_id,actor_kind,visibility)
       VALUES ($1,$2,$3,$4,$5,$6,99,'ACTION_TAKEN',$7,'CLIENT','CLIENT')`,
      [issue.issueId, foreignWorkspace, promotion.id, promotion.revisionId, issue.storeId, observationId, foreignReader],
    )).rejects.toThrow("foreign key");
  });

  it("records separate assignment, due, action, proposed solution and explicit cause events", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    await expect(commandIssue(db, requester, issue.issueId!, 1, { type: "transition", status: "IN_PROGRESS" }))
      .rejects.toBeInstanceOf(IssueForbidden);
    await expect(commandIssue(db, coordinator, issue.issueId!, 1, { type: "transition", status: "RESOLVED" }))
      .rejects.toBeInstanceOf(IssueConflict);
    await expect(commandIssue(db, coordinator, issue.issueId!, 1, { type: "assignment", assignedTo: unassignedCoordinator }))
      .rejects.toBeInstanceOf(IssueInputError);

    await commandIssue(db, coordinator, issue.issueId!, 1, { type: "assignment", assignedTo: coordinator });
    await commandIssue(db, coordinator, issue.issueId!, 2, { type: "due_date", dueAt: "2026-10-20T12:00:00Z" });
    await commandIssue(db, coordinator, issue.issueId!, 3, {
      type: "action_taken", text: "Doplnění materiálu bylo naplánováno.", visibility: "AGENCY_INTERNAL",
    });
    await commandIssue(db, coordinator, issue.issueId!, 4, {
      type: "proposed_solution", text: "Navrhuje se ověřit dostupný prostor.",
    });
    await commandIssue(db, coordinator, issue.issueId!, 5, { type: "transition", status: "IN_PROGRESS" });
    await commandIssue(db, coordinator, issue.issueId!, 6, { type: "transition", status: "RESOLVED" });
    const verified = await commandIssue(db, coordinator, issue.issueId!, 7, { type: "transition", status: "VERIFIED" });
    expect(verified.status).toBe("VERIFIED");
    expect(verified.resolvedAt).toBeInstanceOf(Date);
    expect(verified.verifiedAt).toBeInstanceOf(Date);
    await commandIssue(db, coordinator, issue.issueId!, 8, {
      type: "cause_confirmation", text: "Agentura výslovně potvrdila příčinu po kontrole.",
    });

    const clientTimeline = await getIssueTimeline(db, scopedReader, issue.issueId!);
    const agencyTimeline = await getIssueTimeline(db, coordinator, issue.issueId!);
    expect(clientTimeline.events.some((event) => event.visibility === "AGENCY_INTERNAL")).toBe(false);
    expect(agencyTimeline.events).toHaveLength(clientTimeline.events.length + 1);
    expect(agencyTimeline.events.map((event) => event.eventType)).toEqual([
      "CREATED", "ASSIGNED", "DUE_DATE_CHANGED", "ACTION_TAKEN", "PROPOSED_SOLUTION",
      "STATUS_CHANGED", "STATUS_CHANGED", "STATUS_CHANGED", "CAUSE_CONFIRMED",
    ]);
    expect(agencyTimeline.events.find((event) => event.eventType === "CAUSE_CONFIRMED")?.payload)
      .toMatchObject({ text: "Agentura výslovně potvrdila příčinu po kontrole." });
    expect(await engine.query<{ status: string; reasonText: string }>(
      "SELECT status, reason_text AS \"reasonText\" FROM status_observations WHERE id=$1", [observationId],
    )).toMatchObject({ rows: [{ status: "ISSUE", reasonText: "Původní volný text z importu" }] });
    expect(await engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM status_observations WHERE promotion_id=$1", [promotion.id],
    )).toMatchObject({ rows: [{ count: 1 }] });
  });

  it("rejects stale versions and rolls back an aggregate update if the audit append fails", async () => {
    const issue = await createIssue(db, requester, promotion.id, { observationId });
    await commandIssue(db, requester, issue.issueId!, 1, {
      type: "action_taken", text: "Klient přidal kontext k pozorování.",
    });
    await expect(commandIssue(db, coordinator, issue.issueId!, 1, { type: "assignment", assignedTo: coordinator }))
      .rejects.toBeInstanceOf(IssueConflict);

    await engine.exec(`CREATE FUNCTION fail_issue_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_issue_audit BEFORE INSERT ON issue_events
      FOR EACH ROW WHEN (NEW.event_type = 'ACTION_TAKEN') EXECUTE FUNCTION fail_issue_audit();`);
    await expect(commandIssue(db, coordinator, issue.issueId!, 2, {
      type: "action_taken", text: "Tento příkaz se musí bezpečně vrátit.",
    })).rejects.toThrow("synthetic audit failure");
    const timeline = await getIssueTimeline(db, requester, issue.issueId!);
    expect(timeline.issue.version).toBe(2);
    expect(timeline.events).toHaveLength(2);
    await expect(engine.query(
      "UPDATE issue_events SET payload='{}'::jsonb WHERE issue_id=$1", [issue.issueId],
    )).rejects.toThrow("append-only");
  });
});
