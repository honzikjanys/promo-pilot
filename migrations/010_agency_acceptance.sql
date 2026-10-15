CREATE TABLE agency_memberships (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('agency_admin', 'agency_coordinator')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, role)
);

CREATE TABLE agency_workspace_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  coordinator_user_id uuid NOT NULL,
  coordinator_role text NOT NULL DEFAULT 'agency_coordinator'
    CHECK (coordinator_role = 'agency_coordinator'),
  assigned_by uuid NOT NULL,
  assigner_role text NOT NULL DEFAULT 'agency_admin' CHECK (assigner_role = 'agency_admin'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, coordinator_user_id),
  UNIQUE (id, workspace_id),
  FOREIGN KEY (coordinator_user_id, coordinator_role)
    REFERENCES agency_memberships(user_id, role) ON DELETE RESTRICT,
  FOREIGN KEY (assigned_by, assigner_role)
    REFERENCES agency_memberships(user_id, role) ON DELETE RESTRICT
);

CREATE INDEX agency_workspace_assignments_coordinator_idx
  ON agency_workspace_assignments(coordinator_user_id, workspace_id);

ALTER TABLE promotions ADD COLUMN accepted_revision_id uuid;
ALTER TABLE promotions
  ADD CONSTRAINT promotions_accepted_revision_fk
  FOREIGN KEY (accepted_revision_id, id, workspace_id)
  REFERENCES promotion_revisions(id, promotion_id, workspace_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE agency_acceptances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'NOT_SENT'
    CHECK (status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION', 'ACCEPTED', 'DECLINED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (revision_id),
  UNIQUE (id, workspace_id),
  UNIQUE (revision_id, promotion_id, workspace_id),
  FOREIGN KEY (revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT
);

CREATE INDEX agency_acceptances_workspace_status_idx
  ON agency_acceptances(workspace_id, status, created_at DESC);

CREATE FUNCTION guard_agency_acceptance_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'NOT_SENT' OR NEW.version <> 1 OR NOT EXISTS (
      SELECT 1 FROM approval_requests approval
       WHERE approval.revision_id = NEW.revision_id
         AND approval.promotion_id = NEW.promotion_id
         AND approval.workspace_id = NEW.workspace_id
         AND approval.status = 'APPROVED'
    ) THEN
      RAISE EXCEPTION 'agency acceptance starts at NOT_SENT for an approved exact revision';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE'
     OR ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id, NEW.created_at)
        IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id, OLD.created_at) THEN
    RAISE EXCEPTION 'agency acceptance identity is immutable';
  END IF;
  IF NEW.version <> OLD.version + 1 OR NOT (
    (OLD.status = 'NOT_SENT' AND NEW.status = 'RECEIVED') OR
    (OLD.status = 'RECEIVED' AND NEW.status IN ('NEEDS_INFORMATION', 'ACCEPTED', 'DECLINED')) OR
    (OLD.status = 'NEEDS_INFORMATION' AND NEW.status = 'RECEIVED')
  ) THEN
    RAISE EXCEPTION 'invalid agency acceptance transition or version';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER agency_acceptances_guard
  BEFORE INSERT OR UPDATE OR DELETE ON agency_acceptances
  FOR EACH ROW EXECUTE FUNCTION guard_agency_acceptance_mutation();

CREATE TABLE agency_acceptance_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acceptance_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  from_status text CHECK (from_status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION', 'ACCEPTED', 'DECLINED')),
  to_status text NOT NULL CHECK (to_status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION', 'ACCEPTED', 'DECLINED')),
  actor_id uuid REFERENCES agency_memberships(user_id) ON DELETE RESTRICT,
  actor_role text NOT NULL CHECK (actor_role IN ('SYSTEM', 'agency_coordinator')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (acceptance_id, version),
  FOREIGN KEY (acceptance_id, workspace_id)
    REFERENCES agency_acceptances(id, workspace_id) ON DELETE RESTRICT,
  CHECK ((actor_role = 'SYSTEM' AND actor_id IS NULL) OR
         (actor_role = 'agency_coordinator' AND actor_id IS NOT NULL)),
  CHECK ((to_status NOT IN ('NEEDS_INFORMATION', 'DECLINED')) OR length(trim(coalesce(reason, ''))) > 0)
);

CREATE FUNCTION reject_agency_acceptance_event_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'agency acceptance history is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER agency_acceptance_events_immutable
  BEFORE UPDATE OR DELETE ON agency_acceptance_events
  FOR EACH ROW EXECUTE FUNCTION reject_agency_acceptance_event_mutation();

CREATE FUNCTION guard_promotion_accepted_revision() RETURNS trigger AS $$
DECLARE
  current_revision_no integer;
  candidate_revision_no integer;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.accepted_revision_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.accepted_revision_id IS NOT DISTINCT FROM OLD.accepted_revision_id THEN
    RETURN NEW;
  END IF;
  IF NEW.accepted_revision_id IS NULL OR NOT EXISTS (
    SELECT 1
      FROM agency_acceptances acceptance
      JOIN approval_requests approval
        ON approval.revision_id = acceptance.revision_id
       AND approval.workspace_id = acceptance.workspace_id
       AND approval.promotion_id = acceptance.promotion_id
     WHERE acceptance.revision_id = NEW.accepted_revision_id
       AND acceptance.promotion_id = NEW.id
       AND acceptance.workspace_id = NEW.workspace_id
       AND acceptance.status = 'ACCEPTED'
       AND approval.status = 'APPROVED'
  ) THEN
    RAISE EXCEPTION 'accepted revision requires exact approved agency acceptance';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.accepted_revision_id IS NOT NULL THEN
    SELECT revision_no INTO current_revision_no
      FROM promotion_revisions WHERE id = OLD.accepted_revision_id;
    SELECT revision_no INTO candidate_revision_no
      FROM promotion_revisions WHERE id = NEW.accepted_revision_id;
    IF candidate_revision_no <= current_revision_no THEN
      RAISE EXCEPTION 'accepted revision pointer cannot move backwards';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER promotions_accepted_revision_guard
  BEFORE INSERT OR UPDATE OF accepted_revision_id ON promotions
  FOR EACH ROW EXECUTE FUNCTION guard_promotion_accepted_revision();

INSERT INTO agency_acceptances (workspace_id, promotion_id, revision_id)
SELECT workspace_id, promotion_id, revision_id
  FROM approval_requests
 WHERE status = 'APPROVED'
ON CONFLICT (revision_id) DO NOTHING;

INSERT INTO agency_acceptance_events
  (acceptance_id, workspace_id, version, from_status, to_status, actor_role)
SELECT acceptance.id, acceptance.workspace_id, 1, NULL, 'NOT_SENT', 'SYSTEM'
  FROM agency_acceptances acceptance
  JOIN approval_requests approval
    ON approval.revision_id = acceptance.revision_id
   AND approval.workspace_id = acceptance.workspace_id
 WHERE approval.status = 'APPROVED'
ON CONFLICT (acceptance_id, version) DO NOTHING;

CREATE FUNCTION enforce_agency_acceptance_commit_invariants() RETURNS trigger AS $$
DECLARE
  current_accepted_revision_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM agency_acceptance_events event
       WHERE event.acceptance_id = NEW.id
         AND event.workspace_id = NEW.workspace_id
         AND event.version = 1
         AND event.from_status IS NULL
         AND event.to_status = 'NOT_SENT'
         AND event.actor_role = 'SYSTEM'
         AND event.actor_id IS NULL
    ) THEN
      RAISE EXCEPTION 'initial agency acceptance requires its system audit event';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM agency_acceptance_events event
     WHERE event.acceptance_id = NEW.id
       AND event.workspace_id = NEW.workspace_id
       AND event.version = NEW.version
       AND event.from_status = OLD.status
       AND event.to_status = NEW.status
       AND event.actor_role = 'agency_coordinator'
       AND event.actor_id IS NOT NULL
       AND EXISTS (
         SELECT 1
           FROM agency_workspace_assignments assignment
           JOIN agency_memberships membership
             ON membership.user_id = assignment.coordinator_user_id
            AND membership.role = 'agency_coordinator'
          WHERE assignment.workspace_id = NEW.workspace_id
            AND assignment.coordinator_user_id = event.actor_id
            AND assignment.coordinator_role = 'agency_coordinator'
       )
  ) THEN
    RAISE EXCEPTION 'agency acceptance transition requires its matching assigned coordinator audit event';
  END IF;

  IF NEW.status = 'ACCEPTED' THEN
    SELECT accepted_revision_id INTO current_accepted_revision_id
      FROM promotions
     WHERE id = NEW.promotion_id AND workspace_id = NEW.workspace_id
     FOR UPDATE;
    IF NOT FOUND OR current_accepted_revision_id IS DISTINCT FROM NEW.revision_id THEN
      RAISE EXCEPTION 'accepted agency acceptance requires the exact promotion revision pointer';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER agency_acceptances_commit_invariants
  AFTER INSERT OR UPDATE ON agency_acceptances
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_agency_acceptance_commit_invariants();