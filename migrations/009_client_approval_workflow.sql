ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE memberships
  ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('client_admin', 'requester', 'reader', 'approver'));

CREATE TABLE approval_policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  promotion_type text NOT NULL CHECK (promotion_type IN (
    'CDU', 'Letakova akce', 'Ukol', 'Info o letaku', 'Ticha promocni akce'
  )),
  version_no integer NOT NULL CHECK (version_no > 0),
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
  scope_sealed boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, promotion_type, version_no),
  UNIQUE (id, workspace_id, promotion_type),
  UNIQUE (id, workspace_id)
);

CREATE FUNCTION reject_approval_policy_version_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.scope_sealed IS FALSE
     AND NEW.scope_sealed IS TRUE
     AND ROW(NEW.id, NEW.workspace_id, NEW.promotion_type, NEW.version_no, NEW.steps,
             NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.workspace_id, OLD.promotion_type, OLD.version_no, OLD.steps,
             OLD.created_by, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'approval policy versions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_policy_versions_immutable
  BEFORE UPDATE OR DELETE ON approval_policy_versions
  FOR EACH ROW EXECUTE FUNCTION reject_approval_policy_version_mutation();

CREATE TABLE approval_policy_version_chains (
  policy_version_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  chain_id uuid NOT NULL,
  PRIMARY KEY (policy_version_id, chain_id),
  UNIQUE (policy_version_id, workspace_id, chain_id),
  FOREIGN KEY (policy_version_id, workspace_id)
    REFERENCES approval_policy_versions(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE RESTRICT
);

CREATE INDEX approval_policy_version_chains_workspace_idx
  ON approval_policy_version_chains(workspace_id, policy_version_id);

CREATE FUNCTION guard_approval_policy_version_chain_mutation() RETURNS trigger AS $$
DECLARE
  scope_is_sealed boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'published approval policy chain scopes are immutable';
  END IF;
  SELECT scope_sealed INTO scope_is_sealed
    FROM approval_policy_versions
   WHERE id = NEW.policy_version_id AND workspace_id = NEW.workspace_id
   FOR UPDATE;
  IF NOT FOUND OR scope_is_sealed THEN
    RAISE EXCEPTION 'approval policy chains can only be inserted before scope sealing';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_policy_version_chains_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON approval_policy_version_chains
  FOR EACH ROW EXECUTE FUNCTION guard_approval_policy_version_chain_mutation();

CREATE FUNCTION require_sealed_approval_policy_scope() RETURNS trigger AS $$
DECLARE
  scope_is_sealed boolean;
BEGIN
  SELECT scope_sealed INTO scope_is_sealed
    FROM approval_policy_versions WHERE id = NEW.id;
  IF NOT FOUND OR NOT scope_is_sealed OR NOT EXISTS (
    SELECT 1 FROM approval_policy_version_chains chain_scope
     WHERE chain_scope.policy_version_id = NEW.id
       AND chain_scope.workspace_id = NEW.workspace_id
  ) THEN
    RAISE EXCEPTION 'approval policy versions require a non-empty sealed chain scope';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER approval_policy_versions_scope_sealed_before_commit
  AFTER INSERT OR UPDATE ON approval_policy_versions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_sealed_approval_policy_scope();

CREATE TABLE approval_policy_heads (
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  promotion_type text NOT NULL CHECK (promotion_type IN (
    'CDU', 'Letakova akce', 'Ukol', 'Info o letaku', 'Ticha promocni akce'
  )),
  policy_version_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, promotion_type),
  FOREIGN KEY (policy_version_id, workspace_id, promotion_type)
    REFERENCES approval_policy_versions(id, workspace_id, promotion_type) ON DELETE RESTRICT
);

CREATE FUNCTION guard_approval_policy_head_advance() RETURNS trigger AS $$
DECLARE
  old_version integer;
  new_version integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT version_no INTO old_version FROM approval_policy_versions WHERE id = OLD.policy_version_id;
  END IF;
  SELECT version_no INTO new_version FROM approval_policy_versions WHERE id = NEW.policy_version_id;
  IF NOT FOUND OR (TG_OP = 'UPDATE' AND new_version <= old_version) THEN
    RAISE EXCEPTION 'approval policy head must advance to a newer version';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_policy_heads_advance
  BEFORE INSERT OR UPDATE ON approval_policy_heads
  FOR EACH ROW EXECUTE FUNCTION guard_approval_policy_head_advance();

CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  promotion_type text NOT NULL CHECK (promotion_type IN (
    'CDU', 'Letakova akce', 'Ukol', 'Info o letaku', 'Ticha promocni akce'
  )),
  policy_version_id uuid NOT NULL,
  policy_snapshot jsonb NOT NULL CHECK (jsonb_typeof(policy_snapshot) = 'array'),
  requested_by uuid NOT NULL,
  route_sealed boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'IN_APPROVAL'
    CHECK (status IN ('IN_APPROVAL', 'APPROVED', 'RETURNED', 'REJECTED')),
  current_step integer NOT NULL CHECK (current_step > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (revision_id),
  UNIQUE (id, workspace_id),
  FOREIGN KEY (revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (policy_version_id, workspace_id, promotion_type)
    REFERENCES approval_policy_versions(id, workspace_id, promotion_type) ON DELETE RESTRICT,
  FOREIGN KEY (requested_by, workspace_id)
    REFERENCES memberships(user_id, workspace_id) ON DELETE RESTRICT,
  CHECK ((status = 'IN_APPROVAL' AND closed_at IS NULL)
      OR (status <> 'IN_APPROVAL' AND closed_at IS NOT NULL))
);

ALTER TABLE approval_requests
  ADD CONSTRAINT approval_requests_policy_scope_key
    UNIQUE (id, workspace_id, policy_version_id);

CREATE TABLE approval_request_chains (
  request_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  policy_version_id uuid NOT NULL,
  chain_id uuid NOT NULL,
  PRIMARY KEY (request_id, chain_id),
  FOREIGN KEY (request_id, workspace_id, policy_version_id)
    REFERENCES approval_requests(id, workspace_id, policy_version_id) ON DELETE CASCADE,
  FOREIGN KEY (policy_version_id, workspace_id, chain_id)
    REFERENCES approval_policy_version_chains(policy_version_id, workspace_id, chain_id) ON DELETE RESTRICT
);

CREATE FUNCTION guard_approval_request_chain_mutation() RETURNS trigger AS $$
DECLARE
  route_is_sealed boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'frozen approval request chain scopes are immutable';
  END IF;
  SELECT route_sealed INTO route_is_sealed
    FROM approval_requests WHERE id = NEW.request_id FOR UPDATE;
  IF NOT FOUND OR route_is_sealed THEN
    RAISE EXCEPTION 'approval request chains can only be inserted before route sealing';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_request_chains_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON approval_request_chains
  FOR EACH ROW EXECUTE FUNCTION guard_approval_request_chain_mutation();

CREATE INDEX approval_requests_workspace_created_idx
  ON approval_requests(workspace_id, created_at DESC);
CREATE INDEX approval_requests_promotion_idx
  ON approval_requests(promotion_id, created_at DESC);

CREATE FUNCTION guard_approval_request_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'approval request identity and frozen policy are immutable';
  END IF;
  IF ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id, NEW.promotion_type,
         NEW.policy_version_id, NEW.policy_snapshot, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id, OLD.promotion_type,
         OLD.policy_version_id, OLD.policy_snapshot, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION 'approval request identity and frozen policy are immutable';
  END IF;
  IF OLD.route_sealed AND NOT NEW.route_sealed THEN
    RAISE EXCEPTION 'approval route seal cannot be removed';
  END IF;
  IF NOT OLD.route_sealed AND NEW.route_sealed
     AND OLD.status = 'IN_APPROVAL'
     AND ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id, NEW.promotion_type,
             NEW.policy_version_id, NEW.policy_snapshot, NEW.requested_by, NEW.status,
             NEW.current_step, NEW.version, NEW.created_at, NEW.closed_at)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id, OLD.promotion_type,
             OLD.policy_version_id, OLD.policy_snapshot, OLD.requested_by, OLD.status,
             OLD.current_step, OLD.version, OLD.created_at, OLD.closed_at) THEN
    RETURN NEW;
  END IF;
  IF OLD.status <> 'IN_APPROVAL' OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'approval request must advance exactly one version while open';
  END IF;
  IF NEW.current_step < OLD.current_step OR NEW.current_step > OLD.current_step + 1 THEN
    RAISE EXCEPTION 'approval request steps must advance sequentially';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_requests_guard
  BEFORE UPDATE OR DELETE ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION guard_approval_request_mutation();

CREATE FUNCTION require_sealed_approval_route() RETURNS trigger AS $$
DECLARE
  route_is_sealed boolean;
BEGIN
  SELECT route_sealed INTO route_is_sealed
    FROM approval_requests WHERE id = NEW.id;
  IF NOT FOUND OR NOT route_is_sealed THEN
    RAISE EXCEPTION 'approval route must be sealed before commit';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM approval_request_steps WHERE request_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'approval route must contain at least one step';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM approval_request_chains WHERE request_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'approval route must freeze at least one chain';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM promotion_revision_stores revision_store
     WHERE revision_store.promotion_revision_id = NEW.revision_id
       AND NOT EXISTS (
         SELECT 1 FROM approval_request_chains request_chain
          WHERE request_chain.request_id = NEW.id
            AND request_chain.chain_id = revision_store.chain_id
       )
  ) OR EXISTS (
    SELECT 1
      FROM approval_request_chains request_chain
     WHERE request_chain.request_id = NEW.id
       AND NOT EXISTS (
         SELECT 1 FROM promotion_revision_stores revision_store
          WHERE revision_store.promotion_revision_id = NEW.revision_id
            AND revision_store.chain_id = request_chain.chain_id
       )
  ) THEN
    RAISE EXCEPTION 'approval request chain scope must exactly match the promotion revision stores';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM approval_request_steps step
     WHERE step.request_id = NEW.id
       AND NOT EXISTS (
         SELECT 1 FROM approval_request_approvers approver
          WHERE approver.request_id = step.request_id AND approver.step_no = step.step_no
       )
  ) THEN
    RAISE EXCEPTION 'every approval step must have an assigned approver';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER approval_requests_route_sealed_before_commit
  AFTER INSERT OR UPDATE ON approval_requests
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_sealed_approval_route();

CREATE TABLE approval_request_steps (
  request_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  step_no integer NOT NULL CHECK (step_no > 0),
  decision_mode text NOT NULL CHECK (decision_mode IN ('ANY', 'ALL')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'SKIPPED')),
  PRIMARY KEY (request_id, step_no),
  UNIQUE (request_id, workspace_id, step_no),
  FOREIGN KEY (request_id, workspace_id)
    REFERENCES approval_requests(id, workspace_id) ON DELETE CASCADE
);

CREATE FUNCTION guard_approval_request_step_mutation() RETURNS trigger AS $$
DECLARE
  route_is_sealed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT route_sealed INTO route_is_sealed
      FROM approval_requests WHERE id = NEW.request_id FOR UPDATE;
    IF NOT FOUND OR route_is_sealed THEN
      RAISE EXCEPTION 'approval steps can only be inserted before route sealing';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE'
     OR ROW(NEW.request_id, NEW.workspace_id, NEW.step_no, NEW.decision_mode)
        IS DISTINCT FROM ROW(OLD.request_id, OLD.workspace_id, OLD.step_no, OLD.decision_mode)
     OR OLD.status <> 'PENDING'
     OR NEW.status NOT IN ('COMPLETED', 'SKIPPED') THEN
    RAISE EXCEPTION 'frozen approval steps are immutable except for one-way completion';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_request_steps_guard
  BEFORE INSERT OR UPDATE OR DELETE ON approval_request_steps
  FOR EACH ROW EXECUTE FUNCTION guard_approval_request_step_mutation();

CREATE TABLE approval_request_approvers (
  request_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  step_no integer NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY (request_id, step_no, user_id),
  FOREIGN KEY (request_id, workspace_id, step_no)
    REFERENCES approval_request_steps(request_id, workspace_id, step_no) ON DELETE CASCADE,
  FOREIGN KEY (user_id, workspace_id)
    REFERENCES memberships(user_id, workspace_id) ON DELETE RESTRICT
);

CREATE FUNCTION reject_approval_route_mutation() RETURNS trigger AS $$
DECLARE
  route_is_sealed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT route_sealed INTO route_is_sealed
      FROM approval_requests WHERE id = NEW.request_id FOR UPDATE;
    IF NOT FOUND OR route_is_sealed THEN
      RAISE EXCEPTION 'approval approvers can only be inserted before route sealing';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'frozen approval routes are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_request_approvers_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON approval_request_approvers
  FOR EACH ROW EXECUTE FUNCTION reject_approval_route_mutation();

CREATE TABLE approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  step_no integer NOT NULL,
  actor_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVE', 'RETURN', 'REJECT')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, step_no, actor_id),
  FOREIGN KEY (request_id, workspace_id, step_no)
    REFERENCES approval_request_steps(request_id, workspace_id, step_no) ON DELETE RESTRICT,
  FOREIGN KEY (actor_id, workspace_id)
    REFERENCES memberships(user_id, workspace_id) ON DELETE RESTRICT,
  CHECK ((decision = 'APPROVE') OR length(trim(coalesce(reason, ''))) > 0)
);

CREATE INDEX approval_decisions_request_idx
  ON approval_decisions(request_id, step_no, created_at);

CREATE FUNCTION reject_approval_decision_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'approval decisions are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_decisions_immutable
  BEFORE UPDATE OR DELETE ON approval_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_approval_decision_mutation();