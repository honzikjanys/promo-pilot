import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import { createChain, createStore } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import { createPromotion } from "@/lib/promotion-service";
import { commandIssue, createIssue, getIssueTimeline, IssueConflict } from "@/lib/issue-service";
import { issueHttpError } from "@/lib/issue-http";

// Explicit opt-in only. Never use DATABASE_URL or connect to a normal application DB.
const connectionString = process.env.PROMOPILOT_ISSUE_TEST_URL;
const marker = process.env.PROMOPILOT_ISSUE_TEST_MARKER;
const relayPath = process.env.PROMOPILOT_ISSUE_TEST_RELAY;
const pgDescribe = connectionString ? describe : describe.skip;
let pool: Pool;
let db: Database;
let requester: string, promotionId: string, observationId: string;

// Test-only transport: docker exec connects through the isolated container's
// local socket. It never uses a password or opens the normal app database.
class DockerSocket extends Duplex {
  private readonly child: ChildProcessWithoutNullStreams;
  constructor(path: string) {
    super();
    const relay = "const s=require('node:net').connect('/var/run/postgresql/.s.PGSQL.5432');" +
      "process.stdin.pipe(s);s.pipe(process.stdout);s.on('error',()=>process.exit(1));";
    this.child = spawn("docker", ["exec", "-i", "promo-pilot-verification-postgres-1", path, "-e", relay]);
    this.child.stdout.on("data", (chunk: Buffer) => { if (!this.push(chunk)) this.child.stdout.pause(); });
    this.child.stdout.on("end", () => this.push(null));
    this.child.on("error", (error) => this.destroy(error));
    this.child.on("exit", (code) => { if (code && !this.destroyed) this.destroy(new Error("Docker socket relay failed")); });
    this.child.stderr.resume();
  }
  connect() { process.nextTick(() => this.emit("connect")); return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }
  _read() { this.child.stdout.resume(); }
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.child.stdin.write(chunk, callback);
  }
  _final(callback: (error?: Error | null) => void) { this.child.stdin.end(callback); }
  _destroy(error: Error | null, callback: (error: Error | null) => void) {
    this.child.kill(); callback(error);
  }
}

async function waitForLock(blockedPid: number, blockerPid?: number) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ blockers: number[] }>(
      "SELECT pg_blocking_pids($1) AS blockers", [blockedPid]);
    const blockers = result.rows[0].blockers;
    if (blockerPid ? blockers.includes(blockerPid) : blockers.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("PostgreSQL lock barrier timed out");
}

async function start(client: PoolClient) {
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout='10s'");
  await client.query("SET LOCAL statement_timeout='15s'");
}

async function backendPid(client: PoolClient) {
  return (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
}

async function draft() {
  const version = (await pool.query<{ id: string }>(
    `INSERT INTO observation_reason_catalog_versions (version,label)
     VALUES (nextval('issue_test_catalog_seq'),'synthetic') RETURNING id`)).rows[0].id;
  await pool.query(
    `INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label)
     VALUES ($1,'a','Original A'),($1,'b','Original B')`, [version]);
  return version;
}

pgDescribe("isolated PostgreSQL issue concurrency", () => {
  beforeAll(async () => {
    if (!connectionString || !marker || !relayPath || !/^[0-9a-f-]{36}$/i.test(marker)) {
      throw new Error("Missing test marker or relay");
    }
    const url = new URL(connectionString);
    if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" ||
        !url.port || url.port === "55432" || url.search ||
        !/^\/promopilot_issue_test_[a-f0-9]{32}$/.test(url.pathname) ||
        relayPath !== `/tmp${url.pathname}.node` || url.password) {
      throw new Error("Unsafe PostgreSQL test target");
    }
    pool = new Pool({ connectionString, max: 8, connectionTimeoutMillis: 10000,
      stream: () => new DockerSocket(relayPath) });
    const safe = await pool.query<{ marker: string; version: number }>(
      `SELECT marker, current_setting('server_version_num')::int AS version FROM issue_test_safety_marker`);
    if (safe.rows.length !== 1 || safe.rows[0].marker !== marker || safe.rows[0].version < 170000) {
      throw new Error("Unsafe PostgreSQL test marker or version");
    }
    db = pool as unknown as Database;
    const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
    const before = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations");
    expect(before.rows[0].count).toBe(18);
    await applyMigrations(db, migrations, ["019_reason_catalog_and_issues.sql"]);
    await pool.query("CREATE SEQUENCE issue_test_catalog_seq START 1000");

    requester = (await pool.query<{ id: string }>(
      `INSERT INTO users (email,password_hash,display_name) VALUES ($1,'synthetic','Test') RETURNING id`,
      [`issue-pg-${randomUUID()}@example.test`])).rows[0].id;
    const organization = (await pool.query<{ id: string }>(
      "INSERT INTO organizations (name) VALUES ('Issue PG synthetic') RETURNING id")).rows[0].id;
    const workspace = (await pool.query<{ id: string }>(
      `INSERT INTO client_workspaces (organization_id,name,slug)
       VALUES ($1,'Issue PG synthetic',$2) RETURNING id`, [organization, `issue-pg-${randomUUID()}`])).rows[0].id;
    await pool.query(
      "INSERT INTO memberships (user_id,workspace_id,role,scope_mode) VALUES ($1,$2,'requester','WORKSPACE')",
      [requester, workspace]);
    const chain = await createChain(db, requester, { workspaceId: workspace, code: "PG", name: "Synthetic" });
    const store = await createStore(db, requester, {
      workspaceId: workspace, chainId: chain.id, storeCode: "001", name: "Synthetic", city: "Praha",
      isActive: true, isServiceable: true,
    });
    const panel = await createStorePanel(db, requester, {
      workspaceId: workspace, name: "Synthetic", storeIds: [store.id], acknowledgeUnserviceable: false,
    });
    const promotion = await createPromotion(db, requester, {
      workspaceId: workspace, code: "ISS-PG", title: "Synthetic", productName: "Synthetic",
      type: "CDU", startDate: "2026-10-01", endDate: "2026-10-31",
      panelRevisionId: panel.currentRevisionId, acknowledgeUnserviceable: false,
      questionnaire: { mode: "NONE" },
    });
    promotionId = promotion.id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const batch = (await client.query<{ id: string }>(
        `INSERT INTO status_import_batches (workspace_id,created_by,source_system,mapping_snapshot,
           mapping_version,parsing_snapshot,file_sha256,received_at)
         VALUES ($1,$2,'synthetic','{}',1,'{}',repeat('a',64),now()) RETURNING id`,
        [workspace, requester])).rows[0];
      await client.query("INSERT INTO status_import_rows (batch_id,workspace_id,row_no,feedback) VALUES ($1,$2,2,'{}')",
        [batch.id, workspace]);
      await client.query("UPDATE status_import_batches SET sealed=true WHERE id=$1", [batch.id]);
      observationId = (await client.query<{ id: string }>(
        `INSERT INTO status_observations
           (workspace_id,promotion_id,revision_id,store_id,batch_id,row_no,source_system,content_hash,
            dedup_key,source_status,status,observed_at,observed_date,time_precision,original_time,
            original_timezone,revision_known,received_at)
         VALUES ($1,$2,$3,$4,$5,2,'synthetic',repeat('b',64),'issue-pg','ISSUE','ISSUE',
           '2026-10-12T10:00:00Z','2026-10-12','TIMESTAMP','2026-10-12T10:00:00Z','Z',true,
           (SELECT received_at FROM status_import_batches WHERE id=$5))
         RETURNING id`,
        [workspace, promotion.id, promotion.revisionId, store.id, batch.id])).rows[0].id;
      await client.query(
        `UPDATE status_import_batches SET status='COMMITTED',version=2,committed_at=now(),
           committed_by=$2,commit_key=gen_random_uuid(),inserted_count=1 WHERE id=$1`, [batch.id, requester]);
      await client.query("COMMIT");
    } finally { client.release(); }
  }, 30000);

  afterAll(async () => { if (pool) await pool.end(); });

  for (const action of ["insert", "update", "delete"] as const) {
    it(`serializes ${action} before publication`, async () => {
      const id = await draft();
      const editor = await pool.connect(), publisher = await pool.connect();
      try {
        const editorPid = await backendPid(editor), publisherPid = await backendPid(publisher);
        await start(editor);
        await start(publisher);
        if (action === "insert") await editor.query(
          "INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label) VALUES ($1,'c','Added')", [id]);
        if (action === "update") await editor.query(
          "UPDATE observation_reason_catalog_entries SET label='Edited' WHERE catalog_version_id=$1 AND code='a'", [id]);
        if (action === "delete") await editor.query(
          "DELETE FROM observation_reason_catalog_entries WHERE catalog_version_id=$1 AND code='a'", [id]);
        const publish = publisher.query(
          "UPDATE observation_reason_catalog_versions SET status='PUBLISHED',published_at=now() WHERE id=$1", [id]);
        const settled = publish.then(() => null, (error: unknown) => error);
        await waitForLock(publisherPid, editorPid);
        await editor.query("COMMIT");
        expect(await settled).toBeNull();
        await publisher.query("COMMIT");
        expect((await pool.query<{ status: string }>(
          "SELECT status FROM observation_reason_catalog_versions WHERE id=$1", [id])).rows[0].status).toBe("PUBLISHED");
        const entries = (await pool.query<{ code: string; label: string }>(
          "SELECT code,label FROM observation_reason_catalog_entries WHERE catalog_version_id=$1 ORDER BY code", [id])).rows;
        if (action === "insert") expect(entries.map((entry) => entry.code)).toEqual(["a", "b", "c"]);
        if (action === "update") expect(entries[0].label).toBe("Edited");
        if (action === "delete") expect(entries.map((entry) => entry.code)).toEqual(["b"]);
      } finally {
        await editor.query("ROLLBACK"); await publisher.query("ROLLBACK");
        editor.release(); publisher.release();
      }
    }, 30000);

    it(`rejects ${action} waiting behind publication`, async () => {
      const id = await draft();
      const editor = await pool.connect(), publisher = await pool.connect();
      try {
        const editorPid = await backendPid(editor), publisherPid = await backendPid(publisher);
        await start(publisher); await start(editor);
        await publisher.query(
          "UPDATE observation_reason_catalog_versions SET status='PUBLISHED',published_at=now() WHERE id=$1", [id]);
        const sql = action === "insert"
          ? "INSERT INTO observation_reason_catalog_entries (catalog_version_id,code,label) VALUES ($1,'c','Added')"
          : action === "update"
            ? "UPDATE observation_reason_catalog_entries SET label='Edited' WHERE catalog_version_id=$1 AND code='a'"
            : "DELETE FROM observation_reason_catalog_entries WHERE catalog_version_id=$1 AND code='a'";
        const edit = editor.query(sql, [id]).then(() => null, (error: Error) => error);
        await waitForLock(editorPid, publisherPid);
        await publisher.query("COMMIT");
        expect(await edit).toMatchObject({ message: expect.stringContaining("immutable") });
        await editor.query("ROLLBACK");
        expect((await pool.query<{ status: string }>(
          "SELECT status FROM observation_reason_catalog_versions WHERE id=$1", [id])).rows[0].status).toBe("PUBLISHED");
        const entries = (await pool.query<{ code: string; label: string }>(
          "SELECT code,label FROM observation_reason_catalog_entries WHERE catalog_version_id=$1 ORDER BY code", [id])).rows;
        expect(entries).toEqual([{ code: "a", label: "Original A" }, { code: "b", label: "Original B" }]);
      } finally {
        await editor.query("ROLLBACK"); await publisher.query("ROLLBACK");
        editor.release(); publisher.release();
      }
    }, 30000);
  }

  it("does not publish a catalog emptied by a concurrent committed delete", async () => {
    const id = await draft();
    const editor = await pool.connect(), publisher = await pool.connect();
    try {
      const editorPid = await backendPid(editor), publisherPid = await backendPid(publisher);
      await start(editor); await start(publisher);
      await editor.query("DELETE FROM observation_reason_catalog_entries WHERE catalog_version_id=$1", [id]);
      const publish = publisher.query(
        "UPDATE observation_reason_catalog_versions SET status='PUBLISHED',published_at=now() WHERE id=$1", [id],
      ).then(() => null, (error: Error) => error);
      await waitForLock(publisherPid, editorPid);
      await editor.query("COMMIT");
      expect(await publish).toMatchObject({ message: expect.stringContaining("empty reason catalog") });
      await publisher.query("ROLLBACK");
      const result = await pool.query<{ status: string; count: number }>(
        `SELECT status, (SELECT count(*)::int FROM observation_reason_catalog_entries WHERE catalog_version_id=$1) AS count
           FROM observation_reason_catalog_versions WHERE id=$1`, [id]);
      expect(result.rows[0]).toEqual({ status: "DRAFT", count: 0 });
    } finally {
      await editor.query("ROLLBACK"); await publisher.query("ROLLBACK");
      editor.release(); publisher.release();
    }
  }, 30000);

  it("serializes two real issue creates and maps exactly one conflict to HTTP 409", async () => {
    const gate = await pool.connect();
    const pids: number[] = [];
    const tracked = {
      query: db.query.bind(db),
      connect: async () => {
        const client = await pool.connect();
        pids.push(await backendPid(client));
        return client;
      },
    } as unknown as Database;
    try {
      await start(gate);
      await gate.query("SELECT id FROM status_observations WHERE id=$1 FOR UPDATE", [observationId]);
      const resultsPromise = Promise.allSettled([
        createIssue(tracked, requester, promotionId, { observationId }),
        createIssue(tracked, requester, promotionId, { observationId }),
      ]);
      const deadline = Date.now() + 8000;
      while (pids.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pids).toHaveLength(2);
      await Promise.all(pids.map((pid) => waitForLock(pid)));
      await gate.query("COMMIT");
      const results = await resultsPromise;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((result) => result.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(IssueConflict);
      expect(issueHttpError(rejected[0].reason).status).toBe(409);
      const counts = await pool.query<{ issues: number; events: number }>(
        `SELECT (SELECT count(*)::int FROM issues WHERE observation_id=$1) AS issues,
                (SELECT count(*)::int FROM issue_events WHERE observation_id=$1) AS events`, [observationId]);
      expect(counts.rows[0]).toEqual({ issues: 1, events: 1 });
      const created = results.find((result) => result.status === "fulfilled");
      if (created?.status !== "fulfilled") throw new Error("Missing created issue");
      const issueId = created.value.issueId;
      pids.length = 0;
      await start(gate);
      await gate.query("SELECT id FROM issues WHERE id=$1 FOR UPDATE", [issueId]);
      const commands = Promise.allSettled([
        commandIssue(tracked, requester, issueId, 1, { type: "action_taken", text: "První veřejný zásah." }),
        commandIssue(tracked, requester, issueId, 1, { type: "action_taken", text: "Druhý veřejný zásah." }),
      ]);
      const commandDeadline = Date.now() + 8000;
      while (pids.length < 2 && Date.now() < commandDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pids).toHaveLength(2);
      await Promise.all(pids.map((pid) => waitForLock(pid)));
      await gate.query("COMMIT");
      const commandResults = await commands;
      expect(commandResults.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const failed = commandResults.filter((result) => result.status === "rejected");
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toBeInstanceOf(IssueConflict);
      expect(issueHttpError(failed[0].reason).status).toBe(409);
      const persisted = await pool.query<{ version: number; client_version: number; events: number }>(
        `SELECT version,client_version,
           (SELECT count(*)::int FROM issue_events WHERE issue_id=$1) AS events FROM issues WHERE id=$1`, [issueId]);
      expect(persisted.rows[0]).toEqual({ version: 2, client_version: 2, events: 2 });
      for (const [visibility, increment] of [["CLIENT", 0], ["AGENCY_INTERNAL", 1]] as const) {
        await start(gate);
        await gate.query("UPDATE issues SET version=3,client_version=client_version+$2 WHERE id=$1", [issueId, increment]);
        await gate.query(
          `INSERT INTO issue_events (issue_id,workspace_id,promotion_id,revision_id,store_id,observation_id,
             version,event_type,actor_id,actor_kind,visibility)
           SELECT id,workspace_id,promotion_id,revision_id,store_id,observation_id,
                  3,'ACTION_TAKEN',$2,'AGENCY',$3 FROM issues WHERE id=$1`,
          [issueId, requester, visibility]);
        await expect(gate.query("COMMIT")).rejects.toThrow("matching audit event");
        await gate.query("ROLLBACK");
      }
      const afterRejected = await pool.query<{ version: number; client_version: number; events: number }>(
        `SELECT version,client_version,
           (SELECT count(*)::int FROM issue_events WHERE issue_id=$1) AS events FROM issues WHERE id=$1`, [issueId]);
      expect(afterRejected.rows[0]).toEqual({ version: 2, client_version: 2, events: 2 });
    } finally { await gate.query("ROLLBACK"); gate.release(); }
  }, 30000);

  it("returns an internally consistent timeline when a public write commits during the read", async () => {
    const existing = await pool.query<{ id: string }>("SELECT id FROM issues WHERE observation_id=$1", [observationId]);
    const issueId = existing.rows[0]?.id ?? (await createIssue(db, requester, promotionId, { observationId })).issueId;
    const before = await getIssueTimeline(db, requester, issueId);
    const reader = await pool.connect();
    const readerPid = await backendPid(reader);
    let writerPid = 0;
    let signalRead!: () => void, releaseRead!: () => void;
    const firstRead = new Promise<void>((resolve) => { signalRead = resolve; });
    const resume = new Promise<void>((resolve) => { releaseRead = resolve; });
    let paused = false;
    const pausedReader: Queryable = {
      query: async <Row>(text: string, values: readonly unknown[] = []) => {
        const result = await reader.query(text, [...values]);
        if (!paused && text.includes("FROM issues issue")) {
          paused = true;
          signalRead();
          await resume;
        }
        return { rows: result.rows as Row[] };
      },
    };
    const writer = {
      query: db.query.bind(db),
      connect: async () => {
        const client = await pool.connect();
        writerPid = await backendPid(client);
        return client;
      },
    } as unknown as Database;
    const read = getIssueTimeline(pausedReader, requester, issueId);
    try {
      await Promise.race([firstRead, read.then(() => { throw new Error("Timeline reader did not pause"); })]);
      await commandIssue(writer, requester, issueId, before.issue.version, {
        type: "action_taken", text: "Veřejná změna během načítání.",
      });
      expect(writerPid).not.toBe(readerPid);
      releaseRead();
      const snapshot = await read;
      expect(snapshot.issue.version).toBe(before.issue.version);
      expect(snapshot.events.map((event) => event.version)).toEqual(before.events.map((event) => event.version));
      const current = await getIssueTimeline(db, requester, issueId);
      expect(current.issue.version).toBe(before.issue.version + 1);
      expect(current.events.at(-1)?.version).toBe(current.issue.version);
    } finally {
      releaseRead();
      await read.catch(() => undefined);
      reader.release();
    }
  }, 30000);
});
