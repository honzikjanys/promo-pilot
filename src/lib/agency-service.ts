import { z } from "zod";
import type { Database, Queryable } from "@/lib/db-types";

export const agencyAssignmentInputSchema = z.object({
  email: z.email().trim().toLowerCase(),
  workspaceSlug: z.string().trim().min(1).max(120),
}).strict();

export const agencyDecisionInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["RECEIVED", "NEEDS_INFORMATION", "ACCEPTED", "DECLINED"]),
  reason: z.string().trim().max(2000).optional(),
}).strict().superRefine((input, context) => {
  if ((input.status === "NEEDS_INFORMATION" || input.status === "DECLINED") && !input.reason) {
    context.addIssue({ code: "custom", message: "Tento stav vyžaduje důvod.", path: ["reason"] });
  }
});

export type AgencyDecisionInput = z.infer<typeof agencyDecisionInputSchema>;

export class AgencyNotFoundError extends Error {}
export class AgencyForbiddenError extends Error {}
export class AgencyValidationError extends Error {}
export class AgencyConflictError extends Error {
  constructor(readonly currentVersion: number) {
    super("Agency acceptance was updated by another user");
  }
}

export interface AgencyAssignment {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  coordinatorUserId: string;
  coordinatorEmail: string;
  coordinatorName: string;
  createdAt: Date;
}

export interface AgencyAcceptance {
  id: string;
  workspaceId: string;
  workspaceName: string;
  promotionId: string;
  promotionCode: string;
  revisionId: string;
  revisionNo: number;
  revisionTitle: string;
  productName: string;
  promotionType: string;
  startDate: string;
  endDate: string;
  revisionSnapshot: unknown;
  questionnaireSnapshot: unknown;
  status: "NOT_SENT" | "RECEIVED" | "NEEDS_INFORMATION" | "ACCEPTED" | "DECLINED";
  version: number;
  acceptedRevisionId: string | null;
  stores: { storeCode: string; chainCode: string; name: string; city: string | null }[];
  history: {
    version: number;
    fromStatus: string | null;
    toStatus: string;
    actorName: string | null;
    reason: string | null;
    createdAt: Date;
  }[];
}

export async function getAgencyRole(db: Queryable, userId: string): Promise<string | null> {
  const result = await db.query<{ role: string }>(
    "SELECT role FROM agency_memberships WHERE user_id = $1",
    [userId],
  );
  return result.rows[0]?.role ?? null;
}

export async function listAgencyAssignments(
  db: Queryable,
  userId: string,
): Promise<AgencyAssignment[]> {
  const role = await getAgencyRole(db, userId);
  if (!role) throw new AgencyNotFoundError("Agency membership not found");
  if (role !== "agency_admin") throw new AgencyForbiddenError("Only an agency administrator can manage assignments");
  const result = await db.query<AgencyAssignment>(
    `SELECT assignment.id, assignment.workspace_id AS "workspaceId",
            workspace.name AS "workspaceName", workspace.slug AS "workspaceSlug",
            assignment.coordinator_user_id AS "coordinatorUserId",
            coordinator.email AS "coordinatorEmail", coordinator.display_name AS "coordinatorName",
            assignment.created_at AS "createdAt"
       FROM agency_workspace_assignments assignment
       JOIN client_workspaces workspace ON workspace.id = assignment.workspace_id
       JOIN users coordinator ON coordinator.id = assignment.coordinator_user_id
      WHERE assignment.assigner_role = 'agency_admin'
      ORDER BY workspace.name, coordinator.display_name, assignment.id`,
  );
  return result.rows;
}

export async function assignAgencyCoordinator(
  db: Database,
  userId: string,
  input: z.infer<typeof agencyAssignmentInputSchema>,
): Promise<AgencyAssignment> {
  const parsed = agencyAssignmentInputSchema.safeParse(input);
  if (!parsed.success) throw new AgencyValidationError("Zkontrolujte e-mail a identifikátor pracovního prostoru.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const actor = await client.query<{ role: string }>(
      "SELECT role FROM agency_memberships WHERE user_id = $1 FOR UPDATE",
      [userId],
    );
    if (!actor.rows[0]) throw new AgencyNotFoundError("Agency membership not found");
    if (actor.rows[0].role !== "agency_admin") {
      throw new AgencyForbiddenError("Only an agency administrator can manage assignments");
    }

    const target = await client.query<{ userId: string; workspaceId: string }>(
      `SELECT person.id AS "userId", workspace.id AS "workspaceId"
         FROM users person CROSS JOIN client_workspaces workspace
        WHERE lower(person.email) = $1 AND workspace.slug = $2
        FOR UPDATE OF person, workspace`,
      [parsed.data.email, parsed.data.workspaceSlug],
    );
    const targetRow = target.rows[0];
    if (target.rows.length !== 1 || !targetRow) {
      throw new AgencyNotFoundError("Existing user or workspace was not found");
    }

    await client.query(
      `INSERT INTO agency_memberships (user_id, role)
       VALUES ($1, 'agency_coordinator') ON CONFLICT (user_id) DO NOTHING`,
      [targetRow.userId],
    );
    const membership = await client.query<{ role: string }>(
      "SELECT role FROM agency_memberships WHERE user_id = $1 FOR SHARE",
      [targetRow.userId],
    );
    if (membership.rows[0]?.role !== "agency_coordinator") {
      throw new AgencyValidationError("Uživatel už má jinou agenturní roli; role nebyla změněna.");
    }

    await client.query(
      `INSERT INTO agency_workspace_assignments
         (workspace_id, coordinator_user_id, assigned_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, coordinator_user_id) DO NOTHING`,
      [targetRow.workspaceId, targetRow.userId, userId],
    );
    const assignment = await client.query<AgencyAssignment>(
      `SELECT assignment.id, assignment.workspace_id AS "workspaceId",
              workspace.name AS "workspaceName", workspace.slug AS "workspaceSlug",
              assignment.coordinator_user_id AS "coordinatorUserId",
              coordinator.email AS "coordinatorEmail", coordinator.display_name AS "coordinatorName",
              assignment.created_at AS "createdAt"
         FROM agency_workspace_assignments assignment
         JOIN client_workspaces workspace ON workspace.id = assignment.workspace_id
         JOIN users coordinator ON coordinator.id = assignment.coordinator_user_id
        WHERE assignment.workspace_id = $1 AND assignment.coordinator_user_id = $2`,
      [targetRow.workspaceId, targetRow.userId],
    );
    await client.query("COMMIT");
    return assignment.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function removeAgencyAssignment(
  db: Database,
  userId: string,
  assignmentId: string,
): Promise<void> {
  const result = await db.query(
    `DELETE FROM agency_workspace_assignments assignment
      USING agency_memberships membership
      WHERE assignment.id = $1 AND membership.user_id = $2
        AND membership.role = 'agency_admin' AND assignment.assigner_role = 'agency_admin'
      RETURNING assignment.id`,
    [assignmentId, userId],
  );
  if (!result.rows.length) {
    const actor = await getAgencyRole(db, userId);
    if (!actor) throw new AgencyNotFoundError("Agency membership not found");
    if (actor !== "agency_admin") throw new AgencyForbiddenError("Only an agency administrator can manage assignments");
    throw new AgencyNotFoundError("Assignment not found");
  }
}

export async function listAssignedAgencyAcceptances(
  db: Queryable,
  userId: string,
): Promise<AgencyAcceptance[]> {
  const role = await getAgencyRole(db, userId);
  if (!role) throw new AgencyNotFoundError("Agency membership not found");
  if (role !== "agency_coordinator") {
    throw new AgencyForbiddenError("Acceptance access requires an explicit coordinator assignment");
  }
  const rows = await db.query<Omit<AgencyAcceptance, "stores" | "history">>(
    `SELECT acceptance.id, acceptance.workspace_id AS "workspaceId",
            workspace.name AS "workspaceName", promotion.id AS "promotionId",
            promotion.promotion_code AS "promotionCode", revision.id AS "revisionId",
            revision.revision_no AS "revisionNo", revision.title AS "revisionTitle",
            revision.product_name AS "productName", revision.promotion_type AS "promotionType",
            revision.start_date::text AS "startDate", revision.end_date::text AS "endDate",
            revision.snapshot AS "revisionSnapshot", revision.questionnaire_snapshot AS "questionnaireSnapshot",
            acceptance.status, acceptance.version,
            promotion.accepted_revision_id AS "acceptedRevisionId"
       FROM agency_acceptances acceptance
       JOIN agency_workspace_assignments assignment
         ON assignment.workspace_id = acceptance.workspace_id
        AND assignment.coordinator_user_id = $1
        AND assignment.coordinator_role = 'agency_coordinator'
       JOIN agency_memberships membership
         ON membership.user_id = assignment.coordinator_user_id
        AND membership.role = 'agency_coordinator'
       JOIN client_workspaces workspace ON workspace.id = acceptance.workspace_id
       JOIN promotions promotion
         ON promotion.id = acceptance.promotion_id
        AND promotion.workspace_id = acceptance.workspace_id
       JOIN promotion_revisions revision
         ON revision.id = acceptance.revision_id
        AND revision.promotion_id = acceptance.promotion_id
        AND revision.workspace_id = acceptance.workspace_id
       JOIN approval_requests approval
         ON approval.revision_id = acceptance.revision_id
        AND approval.promotion_id = acceptance.promotion_id
        AND approval.workspace_id = acceptance.workspace_id
        AND approval.status = 'APPROVED'
      WHERE acceptance.workspace_id IN (
        SELECT assigned.workspace_id FROM agency_workspace_assignments assigned
         WHERE assigned.coordinator_user_id = $1 AND assigned.coordinator_role = 'agency_coordinator'
      )
      ORDER BY acceptance.updated_at DESC, acceptance.id`,
    [userId],
  );
  const acceptances: AgencyAcceptance[] = [];
  for (const acceptance of rows.rows) {
    const [stores, history] = await Promise.all([
      db.query<AgencyAcceptance["stores"][number]>(
        `SELECT store_code AS "storeCode", chain_code AS "chainCode", name, city
           FROM promotion_revision_stores
          WHERE promotion_revision_id = $1
          ORDER BY chain_code, store_code, store_id`,
        [acceptance.revisionId],
      ),
      db.query<AgencyAcceptance["history"][number]>(
        `SELECT event.version, event.from_status AS "fromStatus", event.to_status AS "toStatus",
                person.display_name AS "actorName", event.reason, event.created_at AS "createdAt"
           FROM agency_acceptance_events event
           LEFT JOIN agency_memberships membership ON membership.user_id = event.actor_id
           LEFT JOIN users person ON person.id = membership.user_id
          WHERE event.acceptance_id = $1
          ORDER BY event.version`,
        [acceptance.id],
      ),
    ]);
    acceptances.push({ ...acceptance, stores: stores.rows, history: history.rows });
  }
  return acceptances;
}

export async function decideAgencyAcceptance(
  db: Database,
  userId: string,
  acceptanceId: string,
  input: AgencyDecisionInput,
): Promise<{ status: AgencyAcceptance["status"]; version: number }> {
  const parsed = agencyDecisionInputSchema.safeParse(input);
  if (!parsed.success) throw new AgencyValidationError("Zkontrolujte stav, verzi a případný povinný důvod.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const rowResult = await client.query<{
      id: string;
      workspaceId: string;
      promotionId: string;
      revisionId: string;
      revisionNo: number;
      status: AgencyAcceptance["status"];
      version: number;
    }>(
      `SELECT acceptance.id, acceptance.workspace_id AS "workspaceId",
              acceptance.promotion_id AS "promotionId", acceptance.revision_id AS "revisionId",
                  revision.revision_no AS "revisionNo", acceptance.status, acceptance.version
         FROM agency_acceptances acceptance
         JOIN agency_workspace_assignments assignment
           ON assignment.workspace_id = acceptance.workspace_id
          AND assignment.coordinator_user_id = $2
          AND assignment.coordinator_role = 'agency_coordinator'
         JOIN agency_memberships membership
           ON membership.user_id = assignment.coordinator_user_id
          AND membership.role = 'agency_coordinator'
         JOIN approval_requests approval
           ON approval.revision_id = acceptance.revision_id
          AND approval.promotion_id = acceptance.promotion_id
          AND approval.workspace_id = acceptance.workspace_id
          AND approval.status = 'APPROVED'
         JOIN promotion_revisions revision
           ON revision.id = acceptance.revision_id
          AND revision.promotion_id = acceptance.promotion_id
          AND revision.workspace_id = acceptance.workspace_id
        WHERE acceptance.id = $1
        FOR UPDATE OF acceptance`,
      [acceptanceId, userId],
    );
    const acceptance = rowResult.rows[0];
    if (!acceptance) throw new AgencyNotFoundError("Acceptance was not found");
    if (acceptance.version !== parsed.data.expectedVersion) throw new AgencyConflictError(acceptance.version);

    const allowed = acceptance.status === "NOT_SENT"
      ? parsed.data.status === "RECEIVED"
      : acceptance.status === "RECEIVED"
        ? ["NEEDS_INFORMATION", "ACCEPTED", "DECLINED"].includes(parsed.data.status)
        : acceptance.status === "NEEDS_INFORMATION" && parsed.data.status === "RECEIVED";
    if (!allowed) throw new AgencyValidationError("Tento přechod agenturního stavu není povolen.");

    if (parsed.data.status === "ACCEPTED") {
      const promotion = await client.query<{ acceptedRevisionNo: number | null }>(
        `SELECT accepted_revision.revision_no AS "acceptedRevisionNo"
           FROM promotions promotion
           LEFT JOIN promotion_revisions accepted_revision
             ON accepted_revision.id = promotion.accepted_revision_id
            AND accepted_revision.promotion_id = promotion.id
            AND accepted_revision.workspace_id = promotion.workspace_id
          WHERE promotion.id = $1 AND promotion.workspace_id = $2
          FOR UPDATE OF promotion`,
        [acceptance.promotionId, acceptance.workspaceId],
      );
      if (!promotion.rows[0]) throw new AgencyNotFoundError("Promotion not found");
      const acceptedRevisionNo = promotion.rows[0].acceptedRevisionNo;
      if (acceptedRevisionNo !== null && acceptance.revisionNo <= acceptedRevisionNo) {
        throw new AgencyValidationError("Starší revize nemůže nahradit již účinnou novější revizi.");
      }
    }

    const updated = await client.query<{ version: number }>(
      `UPDATE agency_acceptances
          SET status = $1, version = version + 1
        WHERE id = $2 AND version = $3
        RETURNING version`,
      [parsed.data.status, acceptance.id, parsed.data.expectedVersion],
    );
    if (!updated.rows[0]) throw new AgencyConflictError(acceptance.version);
    await client.query(
      `INSERT INTO agency_acceptance_events
         (acceptance_id, workspace_id, version, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'agency_coordinator', $7)`,
      [acceptance.id, acceptance.workspaceId, updated.rows[0].version, acceptance.status,
        parsed.data.status, userId, parsed.data.reason ?? null],
    );
    if (parsed.data.status === "ACCEPTED") {
      await client.query(
        `UPDATE promotions SET accepted_revision_id = $1
          WHERE id = $2 AND workspace_id = $3`,
        [acceptance.revisionId, acceptance.promotionId, acceptance.workspaceId],
      );
    }
    await client.query("COMMIT");
    return { status: parsed.data.status, version: updated.rows[0].version };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}