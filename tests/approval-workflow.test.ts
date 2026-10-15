import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import { createChain, createStore, storeInputSchema, WorkspaceForbiddenError } from "@/lib/reference-data-service";
import { createStorePanel, StorePanelForbiddenError } from "@/lib/store-panel-service";
import { createPromotion, promotionInputSchema, WorkspaceAccessError } from "@/lib/promotion-service";
import {
  ApprovalConflictError,
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  ApprovalValidationError,
  decideApprovalRequest,
  getApprovalPolicyContext,
  getPromotionApprovalOverview,
  setApprovalPolicy,
  submitPromotionForApproval,
} from "@/lib/approval-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));

let engine: PGlite;
let db: Database;
let admin: string;
let requester: string;
let approverA: string;
let approverB: string;
let reader: string;
let foreignRequester: string;
let workspace: string;
let foreignWorkspace: string;
let chainId: string;
let storeId: string;
let panelRevisionId: string;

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
     VALUES ('approval-admin@example.test', 'synthetic', 'Klientský správce'),
            ('approval-requester@example.test', 'synthetic', 'Zadavatel'),
            ('approval-a@example.test', 'synthetic', 'Schvalovatel A'),
            ('approval-b@example.test', 'synthetic', 'Schvalovatel B'),
            ('approval-reader@example.test', 'synthetic', 'Čtenář'),
            ('approval-foreign@example.test', 'synthetic', 'Cizí zadavatel') RETURNING id`,
  );
  [admin, requester, approverA, approverB, reader, foreignRequester] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Approval workspace'), ('Foreign workspace') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Klient A', 'approval-client-a'), ($2, 'Klient B', 'approval-client-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspace, foreignWorkspace] = workspaces.rows.map((item) => item.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'client_admin'), ($3, $2, 'requester'),
            ($4, $2, 'approver'), ($5, $2, 'approver'),
            ($6, $2, 'reader'), ($7, $8, 'requester')`,
    [admin, workspace, requester, approverA, approverB, reader, foreignRequester, foreignWorkspace],
  );
  const chain = await createChain(db, requester, {
    workspaceId: workspace,
    code: "BIL",
    name: "Billa",
  });
  chainId = chain.id;
  const store = await createStore(db, requester, storeInputSchema.parse({
    workspaceId: workspace,
    chainId,
    storeCode: "00123",
    name: "Prodejna Praha",
    city: "Praha",
  }));
  storeId = store.id;
  const panel = await createStorePanel(db, requester, {
    workspaceId: workspace,
    name: "Panel Praha",
    storeIds: [storeId],
    acknowledgeUnserviceable: false,
  });
  panelRevisionId = panel.currentRevisionId;
});

afterEach(async () => {
  await engine.close();
});

async function createTestPromotion(options: {
  author?: string;
  withStores?: boolean;
  questionnaire?: "NONE" | "AUTO";
  code?: string;
  panelRevisionId?: string;
} = {}) {
  return createPromotion(db, options.author ?? requester, promotionInputSchema.parse({
    workspaceId: workspace,
    code: options.code ?? `APPROVAL-${Math.random().toString(16).slice(2, 10)}`,
    title: "Podzimní promoce",
    productName: "Káva 250 g",
    type: "CDU",
    startDate: "2026-11-02",
    endDate: "2026-11-15",
    ...(options.panelRevisionId
      ? { panelRevisionId: options.panelRevisionId }
      : options.withStores === false ? {} : { panelRevisionId }),
    questionnaire: { mode: options.questionnaire ?? "NONE" },
  }));
}

async function configurePolicy(steps: {
  decisionMode: "ANY" | "ALL";
  approverUserIds: string[];
}[], chainIds = [chainId]) {
  return setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds, steps });
}

async function createAdditionalChainPanel(code: string) {
  const chain = await createChain(db, requester, { workspaceId: workspace, code, name: `Řetězec ${code}` });
  const store = await createStore(db, requester, storeInputSchema.parse({
    workspaceId: workspace,
    chainId: chain.id,
    storeCode: `${code}-001`,
    name: `Prodejna ${code}`,
    city: "Praha",
  }));
  return createStorePanel(db, requester, {
    workspaceId: workspace,
    name: `Panel ${code}`,
    storeIds: [store.id],
    acknowledgeUnserviceable: false,
  });
}

async function submit(promotionId: string) {
  return submitPromotionForApproval(db, requester, promotionId, 1);
}

describe("client approval workflow", () => {
  it("keeps the approver role read-only outside assigned approval decisions", async () => {
    await expect(createChain(db, approverA, {
      workspaceId: workspace,
      code: "NO-WRITE",
      name: "Nepovolený řetězec",
    })).rejects.toBeInstanceOf(WorkspaceForbiddenError);
    await expect(createStorePanel(db, approverA, {
      workspaceId: workspace,
      name: "Nepovolený panel",
      storeIds: [storeId],
      acknowledgeUnserviceable: false,
    })).rejects.toBeInstanceOf(StorePanelForbiddenError);
    await expect(createPromotion(db, approverA, promotionInputSchema.parse({
      workspaceId: workspace,
      code: "NO-APPROVER-WRITE",
      title: "Nepovolená akce",
      productName: "Produkt",
      type: "CDU",
      startDate: "2026-11-02",
      endDate: "2026-11-15",
      questionnaire: { mode: "NONE" },
    }))).rejects.toBeInstanceOf(WorkspaceAccessError);
  });

  it("creates immutable policy versions and only client admins can configure them", async () => {
    const first = await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const second = await configurePolicy([{ decisionMode: "ALL", approverUserIds: [approverA, approverB] }]);

    expect(first?.versionNo).toBe(1);
    expect(second?.versionNo).toBe(2);
    await expect(engine.query(
      "UPDATE approval_policy_versions SET steps = '[]'::jsonb WHERE id = $1", [first?.id],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      `UPDATE approval_policy_heads SET policy_version_id = $1
        WHERE workspace_id = $2 AND promotion_type = 'CDU'`,
      [first?.id, workspace],
    )).rejects.toThrow("newer version");
    await expect(setApprovalPolicy(db, requester, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [approverA] }],
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await expect(setApprovalPolicy(db, admin, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [reader] }],
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(setApprovalPolicy(db, admin, workspace, {
      promotionType: "CDU", chainIds: [chainId], steps: [{ decisionMode: "ANY", approverUserIds: [foreignRequester] }],
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(getApprovalPolicyContext(db, requester, workspace, "CDU"))
      .resolves.toMatchObject({
        policy: { versionNo: 2, chainIds: [chainId], chains: [{ code: "BIL" }] },
        chainOptions: [],
        approverOptions: [],
      });
    await expect(getApprovalPolicyContext(db, admin, workspace, "CDU"))
      .resolves.toMatchObject({ chainOptions: [{ id: chainId, code: "BIL" }] });
  });

  it("requires a non-empty same-workspace chain scope and seals it with each policy version", async () => {
    const steps = [{ decisionMode: "ANY" as const, approverUserIds: [approverA] }];
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [], steps }))
      .rejects.toBeInstanceOf(ApprovalValidationError);
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [chainId, chainId], steps }))
      .rejects.toBeInstanceOf(ApprovalValidationError);
    const foreignChain = await createChain(db, foreignRequester, {
      workspaceId: foreignWorkspace, code: "FOR", name: "Cizí řetězec",
    });
    await expect(setApprovalPolicy(db, admin, workspace, { promotionType: "CDU", chainIds: [foreignChain.id], steps }))
      .rejects.toThrow("pouze řetězce z tohoto pracovního prostoru");

    const policy = await configurePolicy(steps);
    await expect(engine.query(
      "INSERT INTO approval_policy_version_chains (policy_version_id, workspace_id, chain_id) VALUES ($1, $2, $3)",
      [policy?.id, workspace, chainId],
    )).rejects.toThrow("before scope sealing");
    await expect(engine.query(
      "UPDATE approval_policy_version_chains SET chain_id = $1 WHERE policy_version_id = $2",
      [foreignChain.id, policy?.id],
    )).rejects.toThrow("immutable");
  });

  it("blocks mixed-chain revisions unless every chain is explicitly included", async () => {
    const secondPanel = await createAdditionalChainPanel("SEC");
    const promotion = await createTestPromotion({ panelRevisionId: secondPanel.currentRevisionId });
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    await expect(submit(promotion.id)).rejects.toThrow("nepokrývá všechny řetězce této revize");
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM approval_requests WHERE revision_id = $1", [promotion.revisionId],
    )).resolves.toMatchObject({ rows: [{ count: 0 }] });

    const expanded = await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, secondPanel.currentRevision.members[0].chainId],
    );
    await expect(submit(promotion.id)).resolves.toMatchObject({ revisionId: promotion.revisionId });
    await expect(getPromotionApprovalOverview(db, approverA, promotion.id))
      .resolves.toMatchObject({
        policyVersionNo: expanded?.versionNo,
        chainScope: [{ code: "SEC" }],
      });
  });

  it("freezes only the chains used by the submitted revision", async () => {
    const additionalPanel = await createAdditionalChainPanel("EXTRA");
    const promotion = await createTestPromotion();
    await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, additionalPanel.currentRevision.members[0].chainId],
    );

    await submit(promotion.id);
    await expect(getPromotionApprovalOverview(db, approverA, promotion.id))
      .resolves.toMatchObject({ chainScope: [{ code: "BIL" }] });
  });

  it("does not expand an existing policy when a new workspace chain is created", async () => {
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const laterPanel = await createAdditionalChainPanel("NEW");
    const promotion = await createTestPromotion({ panelRevisionId: laterPanel.currentRevisionId });
    await expect(submit(promotion.id)).rejects.toThrow("nepokrývá všechny řetězce této revize");
  });

  it("blocks submission when policy is missing, scope is empty, or questionnaire is unconfigured", async () => {
    const noPolicy = await createTestPromotion();
    await expect(submit(noPolicy.id)).rejects.toThrow("není nastaveno schvalovací pravidlo");

    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const noStores = await createTestPromotion({ withStores: false });
    await expect(submit(noStores.id)).rejects.toThrow("alespoň jednu prodejnu");
    const unconfigured = await createTestPromotion({ questionnaire: "AUTO" });
    await expect(submit(unconfigured.id)).rejects.toThrow("výslovně nastavte dotazník");
  });

  it("blocks a route with no eligible approver after excluding the exact revision author", async () => {
    const authoredByAdmin = await createTestPromotion({ author: admin });
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [admin] }]);
    await expect(submitPromotionForApproval(db, requester, authoredByAdmin.id, 1))
      .rejects.toThrow("odlišného od autora revize");
  });

  it("freezes the configured route even when a later policy version changes it", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverB] }]);
    await expect(engine.query(
      "UPDATE approval_requests SET policy_snapshot = '[]'::jsonb WHERE id = $1",
      [submitted.requestId],
    )).rejects.toThrow("frozen policy are immutable");
    await expect(engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 2, 'ANY')`,
      [submitted.requestId, workspace],
    )).rejects.toThrow("before route sealing");
    await expect(engine.query(
      `INSERT INTO approval_request_approvers (request_id, workspace_id, step_no, user_id)
       VALUES ($1, $2, 1, $3)`,
      [submitted.requestId, workspace, approverB],
    )).rejects.toThrow("before route sealing");
    await expect(engine.query(
      "DELETE FROM approval_request_chains WHERE request_id = $1", [submitted.requestId],
    )).rejects.toThrow("immutable");

    const overview = await getPromotionApprovalOverview(db, approverA, promotion.id);
    expect(overview).toMatchObject({
      id: submitted.requestId,
      policyVersionNo: 1,
      steps: [{ approvers: [{ userId: approverA }] }],
      canDecide: true,
    });
    await expect(decideApprovalRequest(db, approverB, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 2 });
  });

  it("does not commit an unsealed or unassigned approval route", async () => {
    const promotion = await createTestPromotion();
    const policy = await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const requestId = crypto.randomUUID();
    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)`,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await expect(engine.query("COMMIT")).rejects.toThrow("must be sealed before commit");
    await engine.query("ROLLBACK");

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)`,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 1, 'ANY')`,
      [requestId, workspace],
    );
    await engine.query(
      `INSERT INTO approval_request_chains (request_id, workspace_id, policy_version_id, chain_id)
       VALUES ($1, $2, $3, $4)`,
      [requestId, workspace, policy?.id, chainId],
    );
    await engine.query("UPDATE approval_requests SET route_sealed = true WHERE id = $1", [requestId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("every approval step must have an assigned approver");
    await engine.query("ROLLBACK");
  });

  it("rejects a sealed request chain scope that differs from the promotion snapshot", async () => {
    const additionalPanel = await createAdditionalChainPanel("SCOPE");
    const combinedPanel = await createStorePanel(db, requester, {
      workspaceId: workspace,
      name: "Smíšený scope",
      storeIds: [storeId, additionalPanel.currentRevision.members[0].storeId],
      acknowledgeUnserviceable: false,
    });
    const promotion = await createTestPromotion({ panelRevisionId: combinedPanel.currentRevisionId });
    const additionalChainId = additionalPanel.currentRevision.members[0].chainId;
    const policy = await configurePolicy(
      [{ decisionMode: "ANY", approverUserIds: [approverA] }],
      [chainId, additionalChainId],
    );
    const requestId = crypto.randomUUID();

    await engine.query("BEGIN");
    await engine.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, 'CDU', $5, '[]'::jsonb, $6, 1)` ,
      [requestId, workspace, promotion.id, promotion.revisionId, policy?.id, requester],
    );
    await engine.query(
      `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
       VALUES ($1, $2, 1, 'ANY')`,
      [requestId, workspace],
    );
    await engine.query(
      `INSERT INTO approval_request_chains (request_id, workspace_id, policy_version_id, chain_id)
       VALUES ($1, $2, $3, $4)`,
      [requestId, workspace, policy?.id, chainId],
    );
    await engine.query(
      `INSERT INTO approval_request_approvers (request_id, workspace_id, step_no, user_id)
       VALUES ($1, $2, 1, $3)`,
      [requestId, workspace, approverA],
    );
    await engine.query("UPDATE approval_requests SET route_sealed = true WHERE id = $1", [requestId]);
    await expect(engine.query("COMMIT")).rejects.toThrow("must exactly match the promotion revision stores");
    await engine.query("ROLLBACK");
  });

  it("applies ANY and ALL semantics with stale-version conflicts", async () => {
    const anyPromotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA, approverB] }]);
    const anyRequest = await submit(anyPromotion.id);
    await decideApprovalRequest(db, approverA, anyRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    await expect(decideApprovalRequest(db, approverB, anyRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(getPromotionApprovalOverview(db, requester, anyPromotion.id))
      .resolves.toMatchObject({ status: "APPROVED", version: 2 });

    const allPromotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ALL", approverUserIds: [approverA, approverB] }]);
    const allRequest = await submit(allPromotion.id);
    await expect(decideApprovalRequest(db, approverA, allRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "IN_APPROVAL", version: 2 });
    await expect(decideApprovalRequest(db, approverB, allRequest.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(decideApprovalRequest(db, approverB, allRequest.requestId, {
      expectedVersion: 2, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 3 });
  });

  it("advances sequentially and does not allow a revision author to approve", async () => {
    const promotion = await createTestPromotion({ author: admin });
    await configurePolicy([
      { decisionMode: "ANY", approverUserIds: [admin, approverA] },
      { decisionMode: "ALL", approverUserIds: [approverB] },
    ]);
    const request = await submitPromotionForApproval(db, requester, promotion.id, 1);
    await expect(decideApprovalRequest(db, admin, request.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
    await decideApprovalRequest(db, approverA, request.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    });
    await expect(getPromotionApprovalOverview(db, approverB, promotion.id))
      .resolves.toMatchObject({ status: "IN_APPROVAL", currentStep: 2, version: 2 });
    await expect(decideApprovalRequest(db, approverB, request.requestId, {
      expectedVersion: 2, decision: "APPROVE",
    })).resolves.toMatchObject({ status: "APPROVED", version: 3 });
  });

  it("returns to a new immutable draft based on the exact submitted revision", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    const before = (await engine.query<{
      title: string;
      snapshot: unknown;
      content_hash: string;
      created_by: string;
    }>(
      "SELECT title, snapshot, content_hash, created_by FROM promotion_revisions WHERE id = $1",
      [submitted.revisionId],
    )).rows[0];

    const decision = await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "RETURN", reason: "Doplňte termín vystavení.",
    });
    expect(decision).toMatchObject({ status: "RETURNED", newDraft: { revisionNo: 2 } });
    const after = (await engine.query(
      "SELECT title, snapshot, content_hash, created_by FROM promotion_revisions WHERE id = $1",
      [submitted.revisionId],
    )).rows[0];
    expect(after).toEqual(before);
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "RETURNED", steps: [{ decisions: [{ reason: "Doplňte termín vystavení." }] }] });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: decision.newDraft?.revisionId }] });
    await expect(engine.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM promotion_revision_stores WHERE promotion_revision_id = $1",
      [decision.newDraft?.revisionId],
    )).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });

  it("rejects without changing the effective draft pointer and requires reasons", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "REJECT",
    })).rejects.toBeInstanceOf(ApprovalValidationError);
    await decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "REJECT", reason: "Mimo plánovací období.",
    });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: promotion.revisionId }] });
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "REJECTED" });
  });

  it("hides cross-tenant requests and denies unassigned same-tenant decisions", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await expect(getPromotionApprovalOverview(db, foreignRequester, promotion.id))
      .rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(decideApprovalRequest(db, foreignRequester, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(decideApprovalRequest(db, reader, submitted.requestId, {
      expectedVersion: 1, decision: "APPROVE",
    })).rejects.toBeInstanceOf(ApprovalForbiddenError);
  });

  it("rolls back the decision and request closure if return cannot append its new revision", async () => {
    const promotion = await createTestPromotion();
    await configurePolicy([{ decisionMode: "ANY", approverUserIds: [approverA] }]);
    const submitted = await submit(promotion.id);
    await engine.exec(`
      CREATE FUNCTION fail_returned_revision() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected append failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_returned_revision BEFORE INSERT ON promotion_revisions
      FOR EACH ROW EXECUTE FUNCTION fail_returned_revision();
    `);

    await expect(decideApprovalRequest(db, approverA, submitted.requestId, {
      expectedVersion: 1, decision: "RETURN", reason: "Opravit zadání.",
    })).rejects.toThrow("injected append failure");
    await expect(getPromotionApprovalOverview(db, requester, promotion.id))
      .resolves.toMatchObject({ status: "IN_APPROVAL", version: 1, steps: [{ decisions: [] }] });
    await expect(engine.query<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM promotions WHERE id = $1", [promotion.id],
    )).resolves.toMatchObject({ rows: [{ current_revision_id: promotion.revisionId }] });
  });
});