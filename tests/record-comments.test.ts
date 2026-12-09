import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRecordComment, listRecordComments, listAssignedCommentTargets, CommentForbidden, CommentInputError, CommentNotFound } from "@/lib/comment-service";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import { commentFixture } from "./comment-fixture";

let f: Awaited<ReturnType<typeof commentFixture>>;
beforeEach(async () => { f = await commentFixture(); });
afterEach(async () => { await f?.engine.close(); });
const text = "Komentář pro klienta.";

describe("stable promotion/store comments", () => {
  it("registers 021 once after 020 and reapplies without altering comments", async () => {
    expect(migrationNames.slice(-2)).toEqual(["020_issue_comments.sql", "021_promotion_store_comments.sql"]);
    const comment = await addRecordComment(f.db, f.requester, "stores", f.store.id, { text });
    await applyMigrations(f.db, fileURLToPath(new URL("../migrations", import.meta.url)), ["021_promotion_store_comments.sql"]);
    expect((await listRecordComments(f.db, f.reader, "stores", f.store.id)).comments[0].id).toBe(comment.id);
  });

  it("rejects TRUNCATE even on an empty table and preserves all comment history", async () => {
    await expect(f.engine.query("TRUNCATE record_comments")).rejects.toThrow("append-only");
    await addRecordComment(f.db, f.requester, "promotions", f.single.id, { text });
    await addRecordComment(f.db, f.coordinator, "stores", f.store.id, {
      text: "Interní historie prodejny.", visibility: "AGENCY_INTERNAL",
    });
    const before = (await f.engine.query("SELECT * FROM record_comments ORDER BY id")).rows;
    for (const statement of [
      "TRUNCATE record_comments",
      "TRUNCATE TABLE ONLY record_comments RESTART IDENTITY CASCADE",
    ]) {
      await expect(f.engine.query(statement)).rejects.toThrow("append-only");
      expect((await f.engine.query("SELECT * FROM record_comments ORDER BY id")).rows).toEqual(before);
    }
  });

  it("enforces target/workspace FKs, exactly one target, actor/visibility/body checks and immutable history", async () => {
    const insert = (workspace: string, promotion: string | null, store: string | null, body = text, actor = "CLIENT", visibility = "CLIENT") =>
      f.engine.query(
        `INSERT INTO record_comments (workspace_id,promotion_id,store_id,actor_id,actor_kind,visibility,body)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`, [workspace, promotion, store, f.requester, actor, visibility, body]);
    await expect(insert(f.foreignWorkspace, null, f.store.id)).rejects.toThrow();
    await expect(insert(f.foreignWorkspace, f.single.id, null)).rejects.toThrow();
    await expect(insert(f.workspace, null, null)).rejects.toThrow();
    await expect(insert(f.workspace, f.single.id, f.store.id)).rejects.toThrow();
    await expect(insert(f.workspace, null, f.store.id, "short")).rejects.toThrow();
    await expect(insert(f.workspace, null, f.store.id, "x".repeat(2001))).rejects.toThrow();
    await expect(insert(f.workspace, null, f.store.id, ` ${text}`)).rejects.toThrow();
    await expect(insert(f.workspace, null, f.store.id, text, "OTHER")).rejects.toThrow();
    await expect(insert(f.workspace, null, f.store.id, text, "CLIENT", "AGENCY_INTERNAL")).rejects.toThrow();
    const comment = await addRecordComment(f.db, f.requester, "promotions", f.single.id, { text });
    for (const change of ["body = 'Updated content'", "actor_kind = 'AGENCY'", "created_at = now()", "visibility = 'AGENCY_INTERNAL'"]) {
      await expect(f.engine.query(`UPDATE record_comments SET ${change} WHERE id=$1`, [comment.id])).rejects.toThrow("append-only");
    }
    await expect(f.engine.query("DELETE FROM record_comments WHERE id=$1", [comment.id])).rejects.toThrow("append-only");
    expect((await listRecordComments(f.db, f.reader, "promotions", f.single.id)).comments).toHaveLength(1);
  });

  it("allows requester/admin writes, reader/approver reads only and denies cross-tenant/missing targets", async () => {
    for (const target of ["promotions", "stores"] as const) {
      const id = target === "promotions" ? f.single.id : f.store.id;
      for (const actor of [f.requester, f.admin]) await addRecordComment(f.db, actor, target, id, { text });
      for (const actor of [f.reader, f.approver]) {
        expect((await listRecordComments(f.db, actor, target, id)).canWrite).toBe(false);
        await expect(addRecordComment(f.db, actor, target, id, { text })).rejects.toBeInstanceOf(CommentForbidden);
      }
      await expect(listRecordComments(f.db, f.foreignUser, target, id)).rejects.toBeInstanceOf(CommentNotFound);
      await expect(addRecordComment(f.db, f.foreignUser, target, id, { text })).rejects.toBeInstanceOf(CommentNotFound);
      await expect(listRecordComments(f.db, f.requester, target, "00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(CommentNotFound);
    }
    await expect(listRecordComments(f.db, f.requester, "stores", f.foreignStore.id)).rejects.toBeInstanceOf(CommentNotFound);
  });

  it("requires the exact store chain and all historical promotion snapshot chains, denying mixed/empty scopes", async () => {
    await addRecordComment(f.db, f.scoped, "stores", f.store.id, { text });
    await addRecordComment(f.db, f.scoped, "promotions", f.single.id, { text });
    for (const [target, id] of [
      ["stores", f.otherStore.id], ["promotions", f.mixed.id], ["promotions", f.empty.id],
    ] as const) {
      await expect(listRecordComments(f.db, f.scoped, target, id)).rejects.toBeInstanceOf(CommentNotFound);
      await expect(addRecordComment(f.db, f.scoped, target, id, { text })).rejects.toBeInstanceOf(CommentNotFound);
    }
    // Catalogue changes cannot expand the immutable promotion scope.
    await f.engine.query("UPDATE stores SET chain_id=$1, store_code='002' WHERE id=$2", [f.chain.id, f.otherStore.id]);
    await expect(listRecordComments(f.db, f.scoped, "promotions", f.mixed.id)).rejects.toBeInstanceOf(CommentNotFound);
    expect((await listRecordComments(f.db, f.scoped, "stores", f.otherStore.id)).canWrite).toBe(true);
    // Even an empty historical revision blocks the stable thread in CHAINS mode.
    await f.engine.query("BEGIN");
    await f.engine.query(
      `INSERT INTO promotion_revisions
        (promotion_id,workspace_id,revision_no,title,product_name,promotion_type,start_date,end_date,
         snapshot,content_hash,created_by,store_snapshot_sealed,questionnaire_mode,revision_operation,change_reason)
       VALUES ($1,$2,2,'History','Synthetic','CDU','2026-10-01','2026-10-31','{}',repeat('a',64),$3,true,'NONE','CHANGE','Synthetic history')`,
      [f.single.id, f.workspace, f.requester]);
    await f.engine.query("COMMIT");
    await expect(listRecordComments(f.db, f.scoped, "promotions", f.single.id)).rejects.toBeInstanceOf(CommentNotFound);
    expect((await listRecordComments(f.db, f.reader, "promotions", f.single.id)).comments).toHaveLength(1);
  });

  it("filters internal bodies/IDs before pagination with no global sequence, count or gaps", async () => {
    for (const target of ["promotions", "stores"] as const) {
      const id = target === "promotions" ? f.single.id : f.store.id;
      const first = await addRecordComment(f.db, f.coordinator, target, id, { text });
      const hidden = await addRecordComment(f.db, f.coordinator, target, id, { text: "Tajný interní komentář.", visibility: "AGENCY_INTERNAL" });
      const last = await addRecordComment(f.db, f.requester, target, id, { text: "Další veřejný komentář." });
      const client = await listRecordComments(f.db, f.reader, target, id);
      expect(client.comments.map((item) => item.id)).toEqual([first.id, last.id]);
      expect(JSON.stringify(client)).not.toContain(hidden.id);
      expect(JSON.stringify(client)).not.toContain(hidden.text);
      expect(client.hasMore).toBe(false);
      expect(Object.keys(client.comments[0]).sort()).toEqual(["actorKind", "createdAt", "id", "text", "visibility"]);
      expect((await listRecordComments(f.db, f.coordinator, target, id)).comments).toHaveLength(3);
      await expect(addRecordComment(f.db, f.requester, target, id, { text, visibility: "AGENCY_INTERNAL" })).rejects.toBeInstanceOf(CommentForbidden);
    }
    await f.engine.query(
      `INSERT INTO record_comments (workspace_id,store_id,actor_id,actor_kind,visibility,body)
       SELECT $1,$2,$3,'AGENCY','AGENCY_INTERNAL','Hidden comment ' || n FROM generate_series(1,60) n`,
      [f.workspace, f.store.id, f.coordinator]);
    expect((await listRecordComments(f.db, f.reader, "stores", f.store.id)).hasMore).toBe(false);
    expect((await listRecordComments(f.db, f.reader, "stores", f.store.id, 2)).comments).toEqual([]);
    expect((await listRecordComments(f.db, f.coordinator, "stores", f.store.id)).hasMore).toBe(true);
    await f.engine.query(
      `INSERT INTO record_comments (workspace_id,store_id,actor_id,actor_kind,visibility,body)
       SELECT $1,$2,$3,'CLIENT','CLIENT','Visible comment ' || n FROM generate_series(1,50) n`,
      [f.workspace, f.store.id, f.requester]);
    const firstPage = await listRecordComments(f.db, f.reader, "stores", f.store.id);
    const secondPage = await listRecordComments(f.db, f.reader, "stores", f.store.id, 2);
    expect(firstPage.comments).toHaveLength(50);
    expect(firstPage.hasMore).toBe(true);
    expect(secondPage.comments).toHaveLength(2);
    expect(secondPage.hasMore).toBe(false);
    expect(new Set([...firstPage.comments, ...secondPage.comments].map((item) => item.id)).size).toBe(52);
  });

  it("requires current coordinator membership and exact assignment, not agency_admin", async () => {
    for (const user of [f.agencyAdmin, f.unassigned]) {
      expect((await listAssignedCommentTargets(f.db, user)).targets).toEqual([]);
      await expect(listRecordComments(f.db, user, "stores", f.store.id)).rejects.toBeInstanceOf(CommentNotFound);
      await expect(addRecordComment(f.db, user, "promotions", f.single.id, { text })).rejects.toBeInstanceOf(CommentNotFound);
    }
    const directory = await listAssignedCommentTargets(f.db, f.coordinator);
    expect(directory.targets.some((item) => item.id === f.single.id)).toBe(true);
    expect(directory.targets.some((item) => item.id === f.foreignStore.id)).toBe(false);
    await expect(addRecordComment(f.db, f.coordinator, "stores", f.foreignStore.id, { text })).rejects.toBeInstanceOf(CommentNotFound);
    await f.engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id=$1", [f.coordinator]);
    await expect(addRecordComment(f.db, f.coordinator, "stores", f.store.id, { text })).rejects.toBeInstanceOf(CommentNotFound);
    expect((await listAssignedCommentTargets(f.db, f.coordinator)).targets).toEqual([]);
  });

  it("trims text and rejects invalid input, mutable fields and invalid pages", async () => {
    const comment = await addRecordComment(f.db, f.requester, "stores", f.store.id, { text: ` \n${text}\t ` });
    expect(comment.text).toBe(text);
    for (const input of [
      { text: "123456789" }, { text: " ".repeat(20) }, { text: "a".repeat(2001) }, { text: 10 },
      { text: "😀".repeat(9) }, { text: "😀".repeat(2001) },
      { text, visibility: "PUBLIC" }, { text, actorId: f.coordinator }, { text, createdAt: "2026-01-01" },
    ]) await expect(addRecordComment(f.db, f.requester, "stores", f.store.id, input)).rejects.toBeInstanceOf(CommentInputError);
    for (const length of [10, 2000]) {
      expect((await addRecordComment(f.db, f.requester, "stores", f.store.id, { text: "a".repeat(length) })).text).toHaveLength(length);
    }
    expect((await addRecordComment(f.db, f.requester, "stores", f.store.id, { text: "😀".repeat(10) })).text).toBe("😀".repeat(10));
    for (const page of [0, -1, 1.5, NaN, 10001]) {
      await expect(listRecordComments(f.db, f.reader, "stores", f.store.id, page)).rejects.toBeInstanceOf(CommentInputError);
    }
  });
});
