import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";
import {
  appendPromotionDraftRevisionWithinTransaction,
  promotionRevisionInputSchema,
  type PromotionSummary,
} from "@/lib/promotion-service";
import { promotionTypes } from "@/lib/questionnaire-service";

const approvalStepSchema = z.object({
  stepNo: z.number().int().positive(),
  decisionMode: z.enum(["ANY", "ALL"]),
  approverUserIds: z.array(z.uuid()).min(1).max(10),
}).strict().superRefine((step, context) => {
  if (new Set(step.approverUserIds).size !== step.approverUserIds.length) {
    context.addIssue({ code: "custom", message: "Schvalovatel nesmí být v kroku uveden vícekrát." });
  }
});

const policyStepsSchema = z.array(approvalStepSchema).min(1).max(5).superRefine((steps, context) => {
  steps.forEach((step, index) => {
    if (step.stepNo !== index + 1) {
      context.addIssue({ code: "custom", message: "Kroky musí být seřazené bez mezer." });
    }
  });
});

export const approvalPolicyInputSchema = z.object({
  promotionType: z.enum(promotionTypes),
  chainIds: z.array(z.uuid()).min(1).max(1000),
  steps: z.array(z.object({
    decisionMode: z.enum(["ANY", "ALL"]),
    approverUserIds: z.array(z.uuid()).min(1).max(10),
  }).strict()).min(1).max(5),
}).strict().superRefine((policy, context) => {
  policy.steps.forEach((step) => {
    if (new Set(step.approverUserIds).size !== step.approverUserIds.length) {
      context.addIssue({ code: "custom", message: "Schvalovatel nesmí být v kroku uveden vícekrát." });
    }
  });
});

export const approvalDecisionInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  decision: z.enum(["APPROVE", "RETURN", "REJECT"]),
  reason: z.string().trim().max(2000).optional(),
}).strict().superRefine((input, context) => {
  if (input.decision !== "APPROVE" && !input.reason) {
    context.addIssue({ code: "custom", message: "Vrácení a zamítnutí vyžaduje důvod.", path: ["reason"] });
  }
});

export type ApprovalPolicyInput = z.infer<typeof approvalPolicyInputSchema>;
export type ApprovalDecisionInput = z.infer<typeof approvalDecisionInputSchema>;

export class ApprovalNotFoundError extends Error {}
export class ApprovalForbiddenError extends Error {}
export class ApprovalValidationError extends Error {}
export class ApprovalConflictError extends Error {
  constructor(readonly currentVersion: number) {
    super("Approval request was updated by another user");
  }
}

export interface ApprovalPolicyContext {
  promotionType: (typeof promotionTypes)[number];
  policy: {
    id: string;
    versionNo: number;
    steps: z.infer<typeof policyStepsSchema>;
    chainIds: string[];
    chains: { id: string; code: string; name: string }[];
  } | null;
  chainOptions: { id: string; code: string; name: string }[];
  approverOptions: { userId: string; displayName: string; role: "approver" | "client_admin" }[];
}

export async function getApprovalPolicyContext(
  db: Queryable,
  userId: string,
  workspaceId: string,
  promotionType: (typeof promotionTypes)[number],
): Promise<ApprovalPolicyContext> {
  const membership = await db.query<{ role: string }>(
    "SELECT role FROM memberships WHERE user_id = $1 AND workspace_id = $2",
    [userId, workspaceId],
  );
  const role = membership.rows[0]?.role;
  if (!role) throw new ApprovalNotFoundError("Workspace not found");

  const policyResult = await db.query<{
    id: string;
    versionNo: number;
    steps: unknown;
  }>(
    `SELECT version.id, version.version_no AS "versionNo", version.steps
       FROM approval_policy_heads head
       JOIN approval_policy_versions version
         ON version.id = head.policy_version_id
        AND version.workspace_id = head.workspace_id
        AND version.promotion_type = head.promotion_type
      WHERE head.workspace_id = $1 AND head.promotion_type = $2`,
    [workspaceId, promotionType],
  );
  const policyRow = policyResult.rows[0];
  let policy: ApprovalPolicyContext["policy"] = null;
  if (policyRow) {
    const parsed = policyStepsSchema.safeParse(policyRow.steps);
    if (parsed.success) {
      const chains = await db.query<{ id: string; code: string; name: string }>(
        `SELECT chain.id, chain.chain_code AS code, chain.name
           FROM approval_policy_version_chains policy_chain
           JOIN chains chain ON chain.id = policy_chain.chain_id
                            AND chain.workspace_id = policy_chain.workspace_id
          WHERE policy_chain.policy_version_id = $1
          ORDER BY chain.chain_code, chain.id`,
        [policyRow.id],
      );
      policy = {
        id: policyRow.id,
        versionNo: policyRow.versionNo,
        steps: parsed.data,
        chainIds: chains.rows.map((chain) => chain.id),
        chains: chains.rows,
      };
    }
  }

  let chainOptions: ApprovalPolicyContext["chainOptions"] = [];
  let approverOptions: ApprovalPolicyContext["approverOptions"] = [];
  if (role === "client_admin") {
    const chains = await db.query<ApprovalPolicyContext["chainOptions"][number]>(
      `SELECT id, chain_code AS code, name FROM chains
        WHERE workspace_id = $1 ORDER BY chain_code, id`,
      [workspaceId],
    );
    chainOptions = chains.rows;
    const options = await db.query<ApprovalPolicyContext["approverOptions"][number]>(
      `SELECT user_row.id AS "userId", user_row.display_name AS "displayName", membership.role
         FROM memberships membership
         JOIN users user_row ON user_row.id = membership.user_id
        WHERE membership.workspace_id = $1
          AND membership.role IN ('approver', 'client_admin')
        ORDER BY user_row.display_name, user_row.id`,
      [workspaceId],
    );
    approverOptions = options.rows;
  }

  return { promotionType, policy, chainOptions, approverOptions };
}

export async function setApprovalPolicy(
  db: Database,
  userId: string,
  workspaceId: string,
  input: ApprovalPolicyInput,
): Promise<ApprovalPolicyContext["policy"]> {
  const parsed = approvalPolicyInputSchema.safeParse(input);
  if (!parsed.success) throw new ApprovalValidationError("Zkontrolujte schvalovací kroky a schvalovatele.");
  if (new Set(parsed.data.chainIds).size !== parsed.data.chainIds.length) {
    throw new ApprovalValidationError("Každý řetězec smí být ve scope uveden pouze jednou.");
  }
  const steps = parsed.data.steps.map((step, index) => ({ stepNo: index + 1, ...step }));
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspace = await client.query<{ id: string }>(
      "SELECT id FROM client_workspaces WHERE id = $1 FOR UPDATE",
      [workspaceId],
    );
    if (!workspace.rows[0]) throw new ApprovalNotFoundError("Workspace not found");
    const membership = await client.query<{ role: string }>(
      "SELECT role FROM memberships WHERE user_id = $1 AND workspace_id = $2 FOR SHARE",
      [userId, workspaceId],
    );
    if (!membership.rows[0]) throw new ApprovalNotFoundError("Workspace not found");
    if (membership.rows[0].role !== "client_admin") {
      throw new ApprovalForbiddenError("Only a client administrator can configure approval policies");
    }

    const chains = await client.query<{ id: string; code: string; name: string }>(
      `SELECT id, chain_code AS code, name FROM chains
        WHERE workspace_id = $1 AND id = ANY($2::uuid[])
        ORDER BY id FOR SHARE`,
      [workspaceId, parsed.data.chainIds],
    );
    if (chains.rows.length !== parsed.data.chainIds.length) {
      throw new ApprovalValidationError("Vyberte pouze řetězce z tohoto pracovního prostoru.");
    }

    const approverIds = [...new Set(steps.flatMap((step) => step.approverUserIds))];
    const eligible = await client.query<{ userId: string; role: string }>(
      `SELECT user_id AS "userId", role FROM memberships
        WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])
          AND role IN ('approver', 'client_admin')`,
      [workspaceId, approverIds],
    );
    if (eligible.rows.length !== approverIds.length) {
      throw new ApprovalValidationError("Každý schvalovatel musí být členem pracovního prostoru s rolí schvalovatel nebo správce klienta.");
    }

    const versionResult = await client.query<{ versionNo: number }>(
      `SELECT coalesce(max(version_no), 0) + 1 AS "versionNo"
         FROM approval_policy_versions WHERE workspace_id = $1 AND promotion_type = $2`,
      [workspaceId, parsed.data.promotionType],
    );
    const versionNo = Number(versionResult.rows[0].versionNo);
    const policyId = randomUUID();
    await client.query(
      `INSERT INTO approval_policy_versions
         (id, workspace_id, promotion_type, version_no, steps, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [policyId, workspaceId, parsed.data.promotionType, versionNo, JSON.stringify(steps), userId],
    );
    await client.query(
      `INSERT INTO approval_policy_version_chains (policy_version_id, workspace_id, chain_id)
       SELECT $1, $2, chain_id FROM unnest($3::uuid[]) AS chain_id`,
      [policyId, workspaceId, parsed.data.chainIds],
    );
    await client.query(
      "UPDATE approval_policy_versions SET scope_sealed = true WHERE id = $1",
      [policyId],
    );
    await client.query(
      `INSERT INTO approval_policy_heads (workspace_id, promotion_type, policy_version_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, promotion_type) DO UPDATE
         SET policy_version_id = EXCLUDED.policy_version_id, updated_at = now()`,
      [workspaceId, parsed.data.promotionType, policyId],
    );
    await client.query("COMMIT");
    return {
      id: policyId,
      versionNo,
      steps,
      chainIds: chains.rows.map((chain) => chain.id),
      chains: chains.rows,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export interface ApprovalRequestSummary {
  id: string;
  revisionId: string;
  revisionNo: number;
  promotionType: string;
  requestedBy: string;
  requestedByName: string;
  status: "IN_APPROVAL" | "APPROVED" | "RETURNED" | "REJECTED";
  currentStep: number;
  version: number;
  createdAt: Date;
  policyVersionNo: number;
  chainScope: { id: string; code: string; name: string }[];
  steps: {
    stepNo: number;
    decisionMode: "ANY" | "ALL";
    status: "PENDING" | "COMPLETED" | "SKIPPED";
    approvers: { userId: string; displayName: string }[];
    decisions: { actorId: string; actorName: string; decision: string; reason: string | null; createdAt: Date }[];
  }[];
  canDecide: boolean;
}

export async function getPromotionApprovalOverview(
  db: Queryable,
  userId: string,
  promotionId: string,
): Promise<ApprovalRequestSummary | null> {
  const result = await db.query<{
    id: string;
    revisionId: string;
    revisionNo: number;
    authorId: string;
    promotionType: string;
    requestedBy: string;
    requestedByName: string;
    status: ApprovalRequestSummary["status"];
    currentStep: number;
    version: number;
    createdAt: Date;
    policyVersionNo: number;
    currentRole: string;
  }>(
    `SELECT request.id, request.revision_id AS "revisionId", revision.revision_no AS "revisionNo",
            request.promotion_type AS "promotionType", request.requested_by AS "requestedBy",
            revision.created_by AS "authorId",
            requester.display_name AS "requestedByName", request.status,
            request.current_step AS "currentStep", request.version, request.created_at AS "createdAt",
            policy.version_no AS "policyVersionNo", membership.role AS "currentRole"
       FROM approval_requests request
       JOIN promotion_revisions revision ON revision.id = request.revision_id
       JOIN users requester ON requester.id = request.requested_by
       JOIN approval_policy_versions policy ON policy.id = request.policy_version_id
       JOIN promotions promotion ON promotion.id = request.promotion_id
       JOIN memberships membership
         ON membership.workspace_id = request.workspace_id AND membership.user_id = $2
      WHERE request.promotion_id = $1 AND promotion.workspace_id = request.workspace_id
      ORDER BY request.created_at DESC
      LIMIT 1`,
    [promotionId, userId],
  );
  const request = result.rows[0];
  if (!request) {
    const access = await db.query(
      `SELECT 1 FROM promotions promotion JOIN memberships membership
         ON membership.workspace_id = promotion.workspace_id
        WHERE promotion.id = $1 AND membership.user_id = $2`,
      [promotionId, userId],
    );
    if (!access.rows[0]) throw new ApprovalNotFoundError("Promotion not found");
    return null;
  }

  const stepResult = await db.query<{
    stepNo: number;
    decisionMode: "ANY" | "ALL";
    status: "PENDING" | "COMPLETED" | "SKIPPED";
  }>(
    `SELECT step_no AS "stepNo", decision_mode AS "decisionMode", status
       FROM approval_request_steps WHERE request_id = $1 ORDER BY step_no`,
    [request.id],
  );
  const steps: ApprovalRequestSummary["steps"] = [];
  for (const step of stepResult.rows) {
    const approvers = await db.query<{ userId: string; displayName: string }>(
      `SELECT assignment.user_id AS "userId", user_row.display_name AS "displayName"
         FROM approval_request_approvers assignment
         JOIN users user_row ON user_row.id = assignment.user_id
        WHERE assignment.request_id = $1 AND assignment.step_no = $2
        ORDER BY user_row.display_name, user_row.id`,
      [request.id, step.stepNo],
    );
    const decisions = await db.query<ApprovalRequestSummary["steps"][number]["decisions"][number]>(
      `SELECT decision.actor_id AS "actorId", user_row.display_name AS "actorName",
              decision.decision, decision.reason, decision.created_at AS "createdAt"
         FROM approval_decisions decision
         JOIN users user_row ON user_row.id = decision.actor_id
        WHERE decision.request_id = $1 AND decision.step_no = $2
        ORDER BY decision.created_at, decision.id`,
      [request.id, step.stepNo],
    );
    steps.push({ ...step, approvers: approvers.rows, decisions: decisions.rows });
  }
  const chainScope = await db.query<ApprovalRequestSummary["chainScope"][number]>(
    `SELECT chain.id, chain.chain_code AS code, chain.name
       FROM approval_request_chains request_chain
       JOIN chains chain ON chain.id = request_chain.chain_id
                        AND chain.workspace_id = request_chain.workspace_id
      WHERE request_chain.request_id = $1
      ORDER BY chain.chain_code, chain.id`,
    [request.id],
  );
  const activeStep = steps.find((step) => step.stepNo === request.currentStep);
  return {
    id: request.id,
    revisionId: request.revisionId,
    revisionNo: request.revisionNo,
    promotionType: request.promotionType,
    requestedBy: request.requestedBy,
    requestedByName: request.requestedByName,
    status: request.status,
    currentStep: request.currentStep,
    version: request.version,
    createdAt: request.createdAt,
    policyVersionNo: request.policyVersionNo,
    chainScope: chainScope.rows,
    steps,
    canDecide: request.status === "IN_APPROVAL"
      && request.authorId !== userId
      && (request.currentRole === "approver" || request.currentRole === "client_admin")
      && Boolean(activeStep?.approvers.some((approver) => approver.userId === userId)),
  };
}

export async function submitPromotionForApproval(
  db: Database,
  userId: string,
  promotionId: string,
  expectedRevisionNo: number,
): Promise<{ requestId: string; revisionId: string; revisionNo: number; version: number }> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const currentResult = await client.query<{
      workspaceId: string;
      revisionId: string;
      revisionNo: number;
      title: string;
      productName: string;
      promotionType: (typeof promotionTypes)[number];
      startDate: string;
      endDate: string;
      authorId: string;
      questionnaireMode: string;
    }>(
      `SELECT promotion.workspace_id AS "workspaceId", revision.id AS "revisionId",
              revision.revision_no AS "revisionNo", revision.title, revision.product_name AS "productName",
              revision.promotion_type AS "promotionType", revision.start_date::text AS "startDate",
              revision.end_date::text AS "endDate", revision.created_by AS "authorId",
              revision.questionnaire_mode AS "questionnaireMode"
         FROM promotions promotion
         JOIN promotion_revisions revision
           ON revision.id = promotion.current_revision_id
          AND revision.promotion_id = promotion.id AND revision.workspace_id = promotion.workspace_id
        WHERE promotion.id = $1
        FOR UPDATE OF promotion`,
      [promotionId],
    );
    const current = currentResult.rows[0];
    if (!current) throw new ApprovalNotFoundError("Promotion not found");

    const membership = await client.query<{ role: string }>(
      "SELECT role FROM memberships WHERE user_id = $1 AND workspace_id = $2 FOR SHARE",
      [userId, current.workspaceId],
    );
    const role = membership.rows[0]?.role;
    if (!role) throw new ApprovalNotFoundError("Promotion not found");
    if (role !== "requester" && role !== "client_admin") {
      throw new ApprovalForbiddenError("Only a requester or client administrator can submit a promotion");
    }
    if (current.revisionNo !== expectedRevisionNo) throw new ApprovalConflictError(current.revisionNo);

    const existing = await client.query(
      "SELECT id FROM approval_requests WHERE revision_id = $1",
      [current.revisionId],
    );
    if (existing.rows.length) {
      throw new ApprovalValidationError("Tato revize již byla odeslána; vytvořte novou revizi pro další pokus.");
    }
    const revisionChains = await client.query<{ chainId: string }>(
      `SELECT DISTINCT chain_id AS "chainId" FROM promotion_revision_stores
        WHERE promotion_revision_id = $1 ORDER BY chain_id`,
      [current.revisionId],
    );
    if (revisionChains.rows.length === 0) {
      throw new ApprovalValidationError("Před odesláním vyberte alespoň jednu prodejnu.");
    }
    if (current.questionnaireMode !== "NONE" && current.questionnaireMode !== "TEMPLATE") {
      throw new ApprovalValidationError("Před odesláním výslovně nastavte dotazník nebo zvolte režim bez dotazníku.");
    }

    await client.query("SELECT id FROM client_workspaces WHERE id = $1 FOR SHARE", [current.workspaceId]);
    const policyResult = await client.query<{
      id: string;
      versionNo: number;
      steps: unknown;
    }>(
      `SELECT policy.id, policy.version_no AS "versionNo", policy.steps
         FROM approval_policy_heads head
         JOIN approval_policy_versions policy
           ON policy.id = head.policy_version_id
          AND policy.workspace_id = head.workspace_id
          AND policy.promotion_type = head.promotion_type
        WHERE head.workspace_id = $1 AND head.promotion_type = $2
        FOR SHARE OF head, policy`,
      [current.workspaceId, current.promotionType],
    );
    const policy = policyResult.rows[0];
    if (!policy) throw new ApprovalValidationError("Pro tento typ akce není nastaveno schvalovací pravidlo.");
    const parsedSteps = policyStepsSchema.safeParse(policy.steps);
    if (!parsedSteps.success) throw new ApprovalValidationError("Schvalovací pravidlo není platné a musí ho opravit správce klienta.");

    const policyChains = await client.query<{ chainId: string }>(
      `SELECT chain_id AS "chainId" FROM approval_policy_version_chains
        WHERE policy_version_id = $1 ORDER BY chain_id`,
      [policy.id],
    );
    const configuredChainIds = new Set(policyChains.rows.map((chain) => chain.chainId));
    if (revisionChains.rows.some((chain) => !configuredChainIds.has(chain.chainId))) {
      throw new ApprovalValidationError(
        `Schvalovací pravidlo verze ${policy.versionNo} nepokrývá všechny řetězce této revize. Správce klienta musí publikovat nové pravidlo se všemi jejími řetězci.`,
      );
    }

    const configuredApprovers = [...new Set(parsedSteps.data.flatMap((step) => step.approverUserIds))];
    const members = await client.query<{ userId: string; role: string }>(
      `SELECT user_id AS "userId", role FROM memberships
        WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])`,
      [current.workspaceId, configuredApprovers],
    );
    const memberRoles = new Map(members.rows.map((member) => [member.userId, member.role]));
    if (configuredApprovers.some((id) => !["approver", "client_admin"].includes(memberRoles.get(id) ?? ""))) {
      throw new ApprovalValidationError("Schvalovací pravidlo obsahuje uživatele, který již nemá roli schvalovatele nebo správce klienta.");
    }
    const routedSteps = parsedSteps.data.map((step) => ({
      ...step,
      approverUserIds: step.approverUserIds.filter((approverId) => approverId !== current.authorId),
    }));
    if (routedSteps.some((step) => step.approverUserIds.length === 0)) {
      throw new ApprovalValidationError("Každý krok musí mít alespoň jednoho schvalovatele odlišného od autora revize.");
    }

    const requestId = randomUUID();
    await client.query(
      `INSERT INTO approval_requests
         (id, workspace_id, promotion_id, revision_id, promotion_type, policy_version_id,
          policy_snapshot, requested_by, current_step)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 1)`,
      [requestId, current.workspaceId, promotionId, current.revisionId, current.promotionType,
        policy.id, JSON.stringify(routedSteps), userId],
    );
    await client.query(
      `INSERT INTO approval_request_chains (request_id, workspace_id, policy_version_id, chain_id)
       SELECT $1, $2, $3, chain_id
         FROM promotion_revision_stores
        WHERE promotion_revision_id = $4
        GROUP BY chain_id
        ORDER BY chain_id`,
      [requestId, current.workspaceId, policy.id, current.revisionId],
    );
    for (const step of routedSteps) {
      await client.query(
        `INSERT INTO approval_request_steps (request_id, workspace_id, step_no, decision_mode)
         VALUES ($1, $2, $3, $4)`,
        [requestId, current.workspaceId, step.stepNo, step.decisionMode],
      );
      for (const approverId of step.approverUserIds) {
        await client.query(
          `INSERT INTO approval_request_approvers (request_id, workspace_id, step_no, user_id)
           VALUES ($1, $2, $3, $4)`,
          [requestId, current.workspaceId, step.stepNo, approverId],
        );
      }
    }
    await client.query(
      "UPDATE approval_requests SET route_sealed = true WHERE id = $1",
      [requestId],
    );
    await client.query("COMMIT");
    return { requestId, revisionId: current.revisionId, revisionNo: current.revisionNo, version: 1 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function decideApprovalRequest(
  db: Database,
  userId: string,
  requestId: string,
  input: ApprovalDecisionInput,
): Promise<{ status: ApprovalRequestSummary["status"]; version: number; newDraft?: PromotionSummary }> {
  const parsed = approvalDecisionInputSchema.safeParse(input);
  if (!parsed.success) throw new ApprovalValidationError("Vrácení a zamítnutí vyžaduje důvod; zkontrolujte také formát požadavku.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const access = await client.query<{
      promotionId: string;
      workspaceId: string;
      revisionId: string;
      requestedBy: string;
      authorId: string;
    }>(
            `SELECT request.promotion_id AS "promotionId", request.workspace_id AS "workspaceId",
              request.revision_id AS "revisionId", request.requested_by AS "requestedBy",
              revision.created_by AS "authorId"
         FROM approval_requests request
         JOIN promotion_revisions revision ON revision.id = request.revision_id
         JOIN memberships membership ON membership.workspace_id = request.workspace_id
        WHERE request.id = $1 AND membership.user_id = $2`,
      [requestId, userId],
    );
    const requestAccess = access.rows[0];
    if (!requestAccess) throw new ApprovalNotFoundError("Approval request not found");

    const promotion = await client.query<{ currentRevisionId: string }>(
      `SELECT current_revision_id AS "currentRevisionId" FROM promotions
        WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [requestAccess.promotionId, requestAccess.workspaceId],
    );
    const requestResult = await client.query<{
      workspaceId: string;
      promotionId: string;
      revisionId: string;
      revisionNo: number;
      title: string;
      productName: string;
      revisionOperation: "CREATE" | "CHANGE" | "CANCEL";
      changeReason: string | null;
      status: ApprovalRequestSummary["status"];
      currentStep: number;
      version: number;
      promotionType: (typeof promotionTypes)[number];
      startDate: string;
      endDate: string;
    }>(
      `SELECT request.workspace_id AS "workspaceId", request.promotion_id AS "promotionId",
              request.revision_id AS "revisionId", revision.revision_no AS "revisionNo",
              revision.title, revision.product_name AS "productName",
              revision.revision_operation AS "revisionOperation",
              revision.change_reason AS "changeReason",
              revision.start_date::text AS "startDate", revision.end_date::text AS "endDate",
              request.status, request.current_step AS "currentStep", request.version,
              request.promotion_type AS "promotionType"
         FROM approval_requests request
         JOIN promotion_revisions revision ON revision.id = request.revision_id
        WHERE request.id = $1 FOR UPDATE OF request`,
      [requestId],
    );
    const request = requestResult.rows[0];
    if (!request || !promotion.rows[0]) throw new ApprovalNotFoundError("Approval request not found");
    if (request.version !== parsed.data.expectedVersion) throw new ApprovalConflictError(request.version);
    if (request.status !== "IN_APPROVAL" || promotion.rows[0].currentRevisionId !== request.revisionId) {
      throw new ApprovalValidationError("Tento požadavek již není otevřený.");
    }

    const membership = await client.query<{ role: string }>(
      "SELECT role FROM memberships WHERE user_id = $1 AND workspace_id = $2 FOR SHARE",
      [userId, request.workspaceId],
    );
    const role = membership.rows[0]?.role;
    if (!role) throw new ApprovalNotFoundError("Approval request not found");
    if (userId === requestAccess.authorId) throw new ApprovalForbiddenError("Autor revize nemůže schválit vlastní akci.");
    if (role !== "approver" && role !== "client_admin") {
      throw new ApprovalForbiddenError("Pouze schvalovatel nebo správce klienta může rozhodnout.");
    }

    const stepResult = await client.query<{ decisionMode: "ANY" | "ALL" }>(
      `SELECT decision_mode AS "decisionMode" FROM approval_request_steps
        WHERE request_id = $1 AND step_no = $2 AND status = 'PENDING' FOR UPDATE`,
      [requestId, request.currentStep],
    );
    const step = stepResult.rows[0];
    const assignment = await client.query(
      `SELECT 1 FROM approval_request_approvers
        WHERE request_id = $1 AND step_no = $2 AND user_id = $3`,
      [requestId, request.currentStep, userId],
    );
    if (!step || !assignment.rows[0]) {
      throw new ApprovalForbiddenError("Tento krok není přiřazen vašemu uživateli.");
    }

    await client.query(
      `INSERT INTO approval_decisions
         (request_id, workspace_id, step_no, actor_id, decision, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [requestId, request.workspaceId, request.currentStep, userId, parsed.data.decision, parsed.data.reason ?? null],
    );
    const now = new Date();
    if (parsed.data.decision === "RETURN" || parsed.data.decision === "REJECT") {
      await client.query(
        `UPDATE approval_request_steps SET status = 'COMPLETED'
          WHERE request_id = $1 AND step_no = $2`,
        [requestId, request.currentStep],
      );
      const finalStatus = parsed.data.decision === "RETURN" ? "RETURNED" : "REJECTED";
      await client.query(
        `UPDATE approval_requests
            SET status = $1, version = version + 1, closed_at = $2
          WHERE id = $3`,
        [finalStatus, now, requestId],
      );
      let newDraft: PromotionSummary | undefined;
      if (parsed.data.decision === "RETURN") {
        const draftInput = promotionRevisionInputSchema.parse({
          expectedVersion: request.revisionNo,
          changeReason: parsed.data.reason,
          title: request.title,
          productName: request.productName,
          type: request.promotionType,
          startDate: request.startDate,
          endDate: request.endDate,
        });
        newDraft = await appendPromotionDraftRevisionWithinTransaction(
          client, requestAccess.requestedBy, request.promotionId, draftInput, true,
          parsed.data.reason,
        );
      }
      await client.query("COMMIT");
      return { status: finalStatus, version: request.version + 1, ...(newDraft ? { newDraft } : {}) };
    }

    const approvedCount = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM approval_decisions
        WHERE request_id = $1 AND step_no = $2 AND decision = 'APPROVE'`,
      [requestId, request.currentStep],
    );
    const assignedCount = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM approval_request_approvers
        WHERE request_id = $1 AND step_no = $2`,
      [requestId, request.currentStep],
    );
    const stepComplete = step.decisionMode === "ANY"
      || Number(approvedCount.rows[0].count) === Number(assignedCount.rows[0].count);
    if (!stepComplete) {
      await client.query("UPDATE approval_requests SET version = version + 1 WHERE id = $1", [requestId]);
      await client.query("COMMIT");
      return { status: "IN_APPROVAL", version: request.version + 1 };
    }

    await client.query(
      `UPDATE approval_request_steps SET status = 'COMPLETED'
        WHERE request_id = $1 AND step_no = $2`,
      [requestId, request.currentStep],
    );
    const nextStep = await client.query<{ stepNo: number }>(
      `SELECT step_no AS "stepNo" FROM approval_request_steps
        WHERE request_id = $1 AND step_no > $2 ORDER BY step_no LIMIT 1`,
      [requestId, request.currentStep],
    );
    if (nextStep.rows[0]) {
      await client.query(
        `UPDATE approval_requests SET current_step = $1, version = version + 1 WHERE id = $2`,
        [nextStep.rows[0].stepNo, requestId],
      );
      await client.query("COMMIT");
      return { status: "IN_APPROVAL", version: request.version + 1 };
    }

    await client.query(
      `UPDATE approval_requests SET status = 'APPROVED', version = version + 1, closed_at = $1
        WHERE id = $2`,
      [now, requestId],
    );
    const acceptance = await client.query<{ id: string; workspaceId: string }>(
      `INSERT INTO agency_acceptances (workspace_id, promotion_id, revision_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (revision_id) DO NOTHING
       RETURNING id, workspace_id AS "workspaceId"`,
      [request.workspaceId, request.promotionId, request.revisionId],
    );
    if (acceptance.rows[0]) {
      await client.query(
        `INSERT INTO agency_acceptance_events
           (acceptance_id, workspace_id, version, from_status, to_status, actor_role)
         VALUES ($1, $2, 1, NULL, 'NOT_SENT', 'SYSTEM')`,
        [acceptance.rows[0].id, acceptance.rows[0].workspaceId],
      );
    }
    await client.query("COMMIT");
    return { status: "APPROVED", version: request.version + 1 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}