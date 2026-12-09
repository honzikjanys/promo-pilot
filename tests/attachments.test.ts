import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import type { Database, Queryable } from "@/lib/db-types";
import { createPromotion, appendPromotionDraftRevision } from "@/lib/promotion-service";
import { createChain, createStore } from "@/lib/reference-data-service";
import { createStorePanel } from "@/lib/store-panel-service";
import { setApprovalPolicy, submitPromotionForApproval, decideApprovalRequest } from "@/lib/approval-service";
import { assignAgencyCoordinator, decideAgencyAcceptance } from "@/lib/agency-service";
import { AttachmentConflict, AttachmentNotFound, downloadAttachment, listAttachments, removeAttachment, uploadAttachment, validateAttachment } from "@/lib/attachment-service";
import { getMembershipScope, MembershipScopeForbidden, MembershipScopeInvalid, setMembershipScope } from "@/lib/membership-scope-service";
import { boundedAttachmentBody, downloadResponse } from "@/lib/attachment-http";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==", "base64");
let engine: PGlite, db: Database;
let workspace: string, foreign: string, requester: string, reader: string, approver: string, admin: string, coordinator: string, otherCoordinator: string, foreignUser: string;
let promotion: { id: string; revisionId: string }, panelRevisionId: string, chainId: string;

beforeEach(async () => {
  engine = new PGlite();
  const queryable: Queryable = { query: async <Row>(text: string, values: readonly unknown[] = []) => {
    if (!values.length && text.split(";").filter((part) => part.trim()).length > 1) {
      await engine.exec(text); return { rows: [] as Row[] };
    }
    return { rows: (await engine.query<Row>(text, [...values])).rows };
  } };
  db = { ...queryable, connect: async () => ({ query: queryable.query, release: () => undefined }) };
  await applyMigrations(db, fileURLToPath(new URL("../migrations", import.meta.url)), migrationNames);
  const users = await engine.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     SELECT 'synthetic-' || n || '@example.test', 'synthetic', 'Test' FROM generate_series(1,8) n RETURNING id`);
  [requester, reader, approver, admin, coordinator, otherCoordinator, foreignUser] = users.rows.map((row) => row.id);
  const org = await engine.query<{ id: string }>("INSERT INTO organizations (name) VALUES ('A'),('B') RETURNING id");
  const ws = await engine.query<{ id: string }>(
    "INSERT INTO client_workspaces (organization_id, name, slug) VALUES ($1,'A','attachment-a'),($2,'B','attachment-b') RETURNING id",
    [org.rows[0].id, org.rows[1].id]);
  [workspace, foreign] = ws.rows.map((row) => row.id);
  await engine.query(`INSERT INTO memberships (user_id,workspace_id,role,scope_mode)
    VALUES ($1,$5,'requester','WORKSPACE'),($2,$5,'reader','WORKSPACE'),($3,$5,'approver','WORKSPACE'),
           ($4,$5,'client_admin','WORKSPACE'),($6,$7,'requester','WORKSPACE')`,
  [requester, reader, approver, admin, workspace, foreignUser, foreign]);
  await engine.query(`INSERT INTO agency_memberships (user_id,role) VALUES ($1,'agency_admin'),($2,'agency_coordinator'),($3,'agency_coordinator')`, [users.rows[7].id, coordinator, otherCoordinator]);
  const chain = await createChain(db, requester, { workspaceId: workspace, code: "BIL", name: "Test" });
  chainId = chain.id;
  const store = await createStore(db, requester, { workspaceId: workspace, chainId, storeCode: "001", name: "Test", city: "Praha", isActive: true, isServiceable: true });
  const panel = await createStorePanel(db, requester, { workspaceId: workspace, name: "Test", storeIds: [store.id], acknowledgeUnserviceable: false });
  panelRevisionId = panel.currentRevisionId;
  promotion = await createPromotion(db, requester, { workspaceId: workspace, code: "ATT-1", title: "Test", productName: "Test", type: "CDU", startDate: "2026-01-01", endDate: "2026-01-02", panelRevisionId, acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" } });
  await assignAgencyCoordinator(db, users.rows[7].id, { workspaceSlug: "attachment-a", email: "synthetic-5@example.test" });
}, 120_000);
afterEach(async () => { await engine.close(); });

async function add(name = "test.png", type = "image/png", data = png) {
  return uploadAttachment(db, requester, promotion.id, promotion.revisionId, name, type, data);
}

describe("private revision attachments", () => {
  it("validates signatures, sizes, safe names and bounded upload bodies", async () => {
    expect(validateAttachment("../../číslo.png", "image/png", png).filename).not.toMatch(/[\/\\\r\n"]/);
    expect(validateAttachment("test.jpg", "image/jpeg", jpeg).mimeType).toBe("image/jpeg");
    const exactlyLimit = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(5242880 - jpeg.length, 1), jpeg.subarray(-2)]);
    expect(validateAttachment("limit.jpg", "image/jpeg", exactlyLimit).mimeType).toBe("image/jpeg");
    for (const [name, type, data] of [
      ["test.png", "image/png", jpeg], ["test.jpg", "image/jpeg", png],
      ["test.svg", "image/svg+xml", png], ["test.pdf", "application/pdf", png],
      ["test.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", png],
      ["test.zip", "application/zip", png], ["truncated.jpg", "image/jpeg", jpeg.subarray(0, jpeg.length - 2)],
      ["corrupt.png", "image/png", Buffer.concat([png.subarray(0, 40), Buffer.from([png[40] ^ 1]), png.subarray(41)])],
      ["test.png", "image/png", Buffer.from("bad")], ["test.png", "image/png", Buffer.alloc(5242881)],
    ] as const) expect(() => validateAttachment(name, type, data)).toThrow();
    const request = new Request("http://localhost", { method: "POST", body: Buffer.alloc(5242881), headers: { "content-length": "1" } });
    await expect(boundedAttachmentBody(request)).rejects.toThrow("5 MiB");
  });

  it("enforces tenant, role, count, immutable artifacts and exact composite links", async () => {
    const attachment = await add();
    expect((await listAttachments(db, reader, promotion.id, promotion.revisionId))[0].id).toBe(attachment.id);
    await expect(listAttachments(db, foreignUser, promotion.id, promotion.revisionId)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(downloadAttachment(db, foreignUser, attachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(add.call(null, "test.png", "image/png", jpeg)).rejects.toThrow();
    await expect(uploadAttachment(db, reader, promotion.id, promotion.revisionId, "test.png", "image/png", png)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(removeAttachment(db, reader, promotion.id, promotion.revisionId, attachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(engine.query("UPDATE promotion_attachments SET bytes = $2 WHERE id = $1", [attachment.id, png])).rejects.toThrow("immutable");
    await expect(engine.query("UPDATE promotion_revision_attachments SET attachment_id = $1 WHERE attachment_id = $1", [attachment.id])).rejects.toThrow("cannot be updated");
    const another = await createPromotion(db, requester, { workspaceId: workspace, code: "ATT-2", title: "Test", productName: "Test", type: "CDU", startDate: "2026-01-01", endDate: "2026-01-02", acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" } });
    const otherAttachment = await uploadAttachment(db, requester, another.id, another.revisionId, "test.png", "image/png", png);
    await expect(engine.query("INSERT INTO promotion_revision_attachments (workspace_id,promotion_id,revision_id,attachment_id) VALUES ($1,$2,$3,$4)", [workspace, promotion.id, promotion.revisionId, otherAttachment.id])).rejects.toThrow("foreign key");
    const foreignPromotion = await createPromotion(db, foreignUser, { workspaceId: foreign, code: "FOREIGN", title: "Test", productName: "Test", type: "CDU", startDate: "2026-01-01", endDate: "2026-01-02", acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" } });
    const foreignAttachment = await uploadAttachment(db, foreignUser, foreignPromotion.id, foreignPromotion.revisionId, "test.png", "image/png", png);
    await expect(engine.query("INSERT INTO promotion_revision_attachments (workspace_id,promotion_id,revision_id,attachment_id) VALUES ($1,$2,$3,$4)", [workspace, promotion.id, promotion.revisionId, foreignAttachment.id])).rejects.toThrow("foreign key");
    for (let i = 1; i < 10; i++) await add();
    await expect(add()).rejects.toBeInstanceOf(AttachmentConflict);
    await removeAttachment(db, requester, promotion.id, promotion.revisionId, attachment.id);
    await expect(downloadAttachment(db, requester, attachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
    expect((await engine.query("SELECT id FROM promotion_attachments WHERE id=$1", [attachment.id])).rows).toHaveLength(1);
  });

  it("restricts every client attachment operation to all chains in the frozen revision snapshot", async () => {
    const allowed = await add();
    const otherChain = await createChain(db, requester, { workspaceId: workspace, code: "OTH", name: "Other" });
    const otherStore = await createStore(db, requester, {
      workspaceId: workspace, chainId: otherChain.id, storeCode: "002", name: "Other", city: "Brno",
      isActive: true, isServiceable: true,
    });
    const otherPanel = await createStorePanel(db, requester, {
      workspaceId: workspace, name: "Other", storeIds: [otherStore.id], acknowledgeUnserviceable: false,
    });
    const otherPromotion = await createPromotion(db, requester, {
      workspaceId: workspace, code: "ATT-OTHER", title: "Other", productName: "Test", type: "CDU",
      startDate: "2026-01-01", endDate: "2026-01-02", panelRevisionId: otherPanel.currentRevisionId,
      acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" },
    });
    const otherAttachment = await uploadAttachment(db, requester, otherPromotion.id, otherPromotion.revisionId, "other.png", "image/png", png);

    const originalStore = (await engine.query<{ storeId: string }>(
      `SELECT store_id AS "storeId" FROM store_panel_revision_stores WHERE panel_revision_id = $1`,
      [panelRevisionId],
    )).rows[0];
    const mixedPanel = await createStorePanel(db, requester, {
      workspaceId: workspace, name: "Mixed", storeIds: [originalStore.storeId, otherStore.id],
      acknowledgeUnserviceable: false,
    });
    const mixedPromotion = await createPromotion(db, requester, {
      workspaceId: workspace, code: "ATT-MIXED", title: "Mixed", productName: "Test", type: "CDU",
      startDate: "2026-01-01", endDate: "2026-01-02", panelRevisionId: mixedPanel.currentRevisionId,
      acknowledgeUnserviceable: false, questionnaire: { mode: "NONE" },
    });
    const mixedAttachment = await uploadAttachment(db, requester, mixedPromotion.id, mixedPromotion.revisionId, "mixed.png", "image/png", png);
    const emptyPromotion = await createPromotion(db, requester, {
      workspaceId: workspace, code: "ATT-EMPTY", title: "Empty", productName: "Test", type: "CDU",
      startDate: "2026-01-01", endDate: "2026-01-02", acknowledgeUnserviceable: false,
      questionnaire: { mode: "NONE" },
    });
    const emptyAttachment = await uploadAttachment(db, requester, emptyPromotion.id, emptyPromotion.revisionId, "empty.png", "image/png", png);
    expect((await listAttachments(db, requester, emptyPromotion.id, emptyPromotion.revisionId)).map(({ id }) => id))
      .toEqual([emptyAttachment.id]);

    await setMembershipScope(db, admin.toUpperCase(), workspace, requester.toUpperCase(), {
      scopeMode: "CHAINS", chainIds: [chainId.toUpperCase()],
    });
    const scope = await getMembershipScope(db, admin.toUpperCase(), workspace, requester.toUpperCase());
    expect(scope).toMatchObject({ scopeMode: "CHAINS", chainIds: [chainId] });
    expect((await listAttachments(db, requester, promotion.id, promotion.revisionId)).map(({ id }) => id)).toEqual([allowed.id]);
    expect((await downloadAttachment(db, requester, allowed.id)).id).toBe(allowed.id);

    for (const [targetPromotion, targetAttachment] of [
      [otherPromotion, otherAttachment],
      [mixedPromotion, mixedAttachment],
      [emptyPromotion, emptyAttachment],
    ] as const) {
      await expect(listAttachments(db, requester, targetPromotion.id, targetPromotion.revisionId)).rejects.toBeInstanceOf(AttachmentNotFound);
      await expect(downloadAttachment(db, requester, targetAttachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
      await expect(removeAttachment(db, requester, targetPromotion.id, targetPromotion.revisionId, targetAttachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
      await expect(uploadAttachment(db, requester, targetPromotion.id, targetPromotion.revisionId, "denied.png", "image/png", png)).rejects.toBeInstanceOf(AttachmentNotFound);
    }

    const newUser = (await engine.query<{ id: string }>(
      "INSERT INTO users (email,password_hash,display_name) VALUES ('new-member@example.test','synthetic','New') RETURNING id",
    )).rows[0].id;
    await engine.query("INSERT INTO memberships (user_id,workspace_id,role) VALUES ($1,$2,'reader')", [newUser, workspace]);
    await expect(listAttachments(db, newUser, promotion.id, promotion.revisionId)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(setMembershipScope(db, requester, workspace, reader, { scopeMode: "CHAINS", chainIds: [chainId] }))
      .rejects.toBeInstanceOf(MembershipScopeForbidden);
    await expect(setMembershipScope(db, admin, workspace, requester, { scopeMode: "CHAINS", chainIds: [randomUUID()] }))
      .rejects.toBeInstanceOf(MembershipScopeInvalid);
    const foreignChain = await createChain(db, foreignUser, { workspaceId: foreign, code: "EXT", name: "Foreign" });
    await expect(setMembershipScope(db, admin, workspace, requester, { scopeMode: "CHAINS", chainIds: [foreignChain.id] }))
      .rejects.toBeInstanceOf(MembershipScopeInvalid);

    await engine.exec(`
      CREATE FUNCTION fail_membership_scope_audit_insert() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'synthetic scope audit failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_membership_scope_audit_insert
        BEFORE INSERT ON membership_scope_audit
        FOR EACH ROW EXECUTE FUNCTION fail_membership_scope_audit_insert();
    `);
    await expect(setMembershipScope(db, admin, workspace, requester, { scopeMode: "CHAINS", chainIds: [chainId, otherChain.id] }))
      .rejects.toThrow("synthetic scope audit failure");
    await engine.exec("DROP TRIGGER fail_membership_scope_audit_insert ON membership_scope_audit; DROP FUNCTION fail_membership_scope_audit_insert();");
    expect(await getMembershipScope(db, admin, workspace, requester))
      .toMatchObject({ scopeMode: "CHAINS", chainIds: [chainId] });
    const firstAudit = (await engine.query<{ previousScope: unknown; newScope: unknown }>(
      `SELECT previous_scope AS "previousScope", new_scope AS "newScope"
         FROM membership_scope_audit
        WHERE membership_id = (SELECT id FROM memberships WHERE user_id = $1)`,
      [requester],
    )).rows[0];
    expect(firstAudit.previousScope).toEqual({ scopeMode: "WORKSPACE", chainIds: [] });
    expect(firstAudit.newScope).toEqual({ scopeMode: "CHAINS", chainIds: [chainId] });

    await setMembershipScope(db, admin, workspace, requester, { scopeMode: "CHAINS", chainIds: [] });
    await expect(listAttachments(db, requester, promotion.id, promotion.revisionId)).rejects.toBeInstanceOf(AttachmentNotFound);
    expect((await engine.query("SELECT id FROM membership_scope_audit WHERE membership_id = (SELECT id FROM memberships WHERE user_id = $1)", [requester])).rows).toHaveLength(2);
  });

  it("seals submitted links, permits only assigned agency on exact acceptance and copies references to a new draft", async () => {
    const attachment = await add();
    await expect(listAttachments(db, coordinator, promotion.id, promotion.revisionId, true)).rejects.toBeInstanceOf(AttachmentNotFound);
    await setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [approver] }] });
    const submitted = await submitPromotionForApproval(db, requester, promotion.id, 1);
    await expect(removeAttachment(db, requester, promotion.id, promotion.revisionId, attachment.id)).rejects.toBeInstanceOf(AttachmentNotFound);
    await expect(engine.query("DELETE FROM promotion_revision_attachments WHERE attachment_id=$1", [attachment.id])).rejects.toThrow("current unsubmitted draft");
    await decideApprovalRequest(db, approver, submitted.requestId, { expectedVersion: 1, decision: "APPROVE" });
    const acceptance = await engine.query<{ id: string }>("SELECT id FROM agency_acceptances WHERE revision_id=$1", [promotion.revisionId]);
    await decideAgencyAcceptance(db, coordinator, acceptance.rows[0].id, { expectedVersion: 1, status: "RECEIVED" });
    await decideAgencyAcceptance(db, coordinator, acceptance.rows[0].id, { expectedVersion: 2, status: "ACCEPTED" });
    expect((await listAttachments(db, coordinator, promotion.id, promotion.revisionId, true))[0].id).toBe(attachment.id);
    await expect(downloadAttachment(db, otherCoordinator, attachment.id, true)).rejects.toBeInstanceOf(AttachmentNotFound);
    const downloaded = await downloadAttachment(db, coordinator, attachment.id, true);
    const response = downloadResponse(downloaded);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    const next = await appendPromotionDraftRevision(db, requester, promotion.id, {
      title: "Změněná akce", productName: "Test", type: "CDU", startDate: "2026-01-01", endDate: "2026-01-02",
      expectedVersion: 1, changeReason: "Změna zadání promoce", acknowledgeUnserviceable: false,
    });
    expect((await listAttachments(db, requester, promotion.id, next.revisionId))[0].id).toBe(attachment.id);
    await removeAttachment(db, requester, promotion.id, next.revisionId, attachment.id);
    expect((await listAttachments(db, requester, promotion.id, promotion.revisionId))[0].id).toBe(attachment.id);
    await expect(engine.query("INSERT INTO promotion_revision_attachments (workspace_id,promotion_id,revision_id,attachment_id) VALUES ($1,$2,$3,$4)", [workspace, promotion.id, promotion.revisionId, randomUUID()])).rejects.toThrow("current unsubmitted draft");
    await engine.query("DELETE FROM agency_workspace_assignments WHERE coordinator_user_id=$1", [coordinator]);
    await expect(downloadAttachment(db, coordinator, attachment.id, true)).rejects.toBeInstanceOf(AttachmentNotFound);
  });
});
