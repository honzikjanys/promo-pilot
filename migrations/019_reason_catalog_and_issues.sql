-- Versioned, provisional reason catalog. Published meanings are immutable;
-- agency confirmation must create a later version rather than rewrite history.
CREATE TABLE observation_reason_catalog_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version integer NOT NULL UNIQUE CHECK (version > 0),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED')),
  label text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CHECK ((status = 'DRAFT' AND published_at IS NULL) OR
         (status = 'PUBLISHED' AND published_at IS NOT NULL)),
  UNIQUE (id, status)
);

CREATE TABLE observation_reason_catalog_entries (
  catalog_version_id uuid NOT NULL REFERENCES observation_reason_catalog_versions(id) ON DELETE RESTRICT,
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,79}$'),
  label text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 240),
  provisional boolean NOT NULL DEFAULT true,
  PRIMARY KEY (catalog_version_id, code),
  UNIQUE (catalog_version_id, code, label)
);

CREATE FUNCTION guard_reason_catalog_version() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'reason catalog versions are immutable'; END IF;
  IF OLD.status = 'PUBLISHED' THEN RAISE EXCEPTION 'published reason catalog versions are immutable'; END IF;
  IF ROW(NEW.id, NEW.version, NEW.created_at) IS DISTINCT FROM
     ROW(OLD.id, OLD.version, OLD.created_at) THEN
    RAISE EXCEPTION 'reason catalog version identity is immutable';
  END IF;
  IF NEW.status <> OLD.status AND NOT (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED') THEN
    RAISE EXCEPTION 'invalid reason catalog publication transition';
  END IF;
  IF NEW.status = 'PUBLISHED' AND NOT EXISTS (
    SELECT 1 FROM observation_reason_catalog_entries WHERE catalog_version_id = OLD.id
  ) THEN RAISE EXCEPTION 'cannot publish an empty reason catalog'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reason_catalog_version_guard
  BEFORE UPDATE OR DELETE ON observation_reason_catalog_versions
  FOR EACH ROW EXECUTE FUNCTION guard_reason_catalog_version();

CREATE FUNCTION guard_reason_catalog_entry() RETURNS trigger AS $$
DECLARE version_status text;
BEGIN
  SELECT status INTO version_status FROM observation_reason_catalog_versions
   WHERE id = coalesce(OLD.catalog_version_id, NEW.catalog_version_id)
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reason catalog version does not exist' USING ERRCODE = '23503';
  END IF;
  IF version_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'published reason catalog entries are immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.catalog_version_id <> OLD.catalog_version_id THEN
    RAISE EXCEPTION 'reason catalog entry cannot change version';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reason_catalog_entry_guard
  BEFORE INSERT OR UPDATE OR DELETE ON observation_reason_catalog_entries
  FOR EACH ROW EXECUTE FUNCTION guard_reason_catalog_entry();

INSERT INTO observation_reason_catalog_versions (version, status, label, published_at)
VALUES (1, 'DRAFT', 'Výchozí číselník důvodů — provizorní, potvrzení agenturou čeká', NULL);
INSERT INTO observation_reason_catalog_entries (catalog_version_id, code, label, provisional)
SELECT version.id, seed.code, seed.label, true
  FROM observation_reason_catalog_versions version
 CROSS JOIN (VALUES
   ('shortage_of_goods', 'Nedostatek zboží — provizorní, význam čeká na potvrzení agenturou'),
   ('material_not_delivered', 'Materiál nedoručen — provizorní, význam čeká na potvrzení agenturou'),
   ('rejected_by_store', 'Odmítnuto prodejnou — provizorní, význam čeká na potvrzení agenturou'),
   ('insufficient_space', 'Nedostatek místa — provizorní, význam čeká na potvrzení agenturou'),
   ('damaged_display', 'Poškozené vystavení — provizorní, význam čeká na potvrzení agenturou'),
   ('missing_from_planogram', 'Chybí v rozkresu — provizorní, význam čeká na potvrzení agenturou'),
   ('other', 'Jiné — provizorní, význam čeká na potvrzení agenturou'),
   ('unknown', 'Neznámé — provizorní, význam čeká na potvrzení agenturou')
 ) AS seed(code, label)
 WHERE version.version = 1;
UPDATE observation_reason_catalog_versions
   SET status = 'PUBLISHED', published_at = now()
 WHERE version = 1;

ALTER TABLE status_observations
  ADD CONSTRAINT status_observations_reason_identity
    UNIQUE (id, workspace_id, promotion_id, revision_id, store_id, status);

CREATE TABLE status_observation_reasons (
  observation_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  observation_status text NOT NULL DEFAULT 'ISSUE'
    CHECK (observation_status IN ('OK', 'PARTIAL', 'ISSUE', 'UNKNOWN', 'NOT_APPLICABLE')),
  catalog_version_id uuid NOT NULL REFERENCES observation_reason_catalog_versions(id) ON DELETE RESTRICT,
  reason_code text NOT NULL,
  label_snapshot text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (observation_id, catalog_version_id, reason_code),
  FOREIGN KEY (observation_id, workspace_id, promotion_id, revision_id, store_id, observation_status)
    REFERENCES status_observations(id, workspace_id, promotion_id, revision_id, store_id, status) ON DELETE RESTRICT,
  FOREIGN KEY (catalog_version_id, reason_code, label_snapshot)
    REFERENCES observation_reason_catalog_entries(catalog_version_id, code, label) ON DELETE RESTRICT,
  CHECK (length(label_snapshot) BETWEEN 1 AND 240),
  UNIQUE (observation_id, workspace_id, catalog_version_id, reason_code)
);

CREATE FUNCTION guard_observation_reason() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'observation reasons are append-only'; END IF;
  IF NOT EXISTS (SELECT 1 FROM observation_reason_catalog_versions
                  WHERE id = NEW.catalog_version_id AND status = 'PUBLISHED') THEN
    RAISE EXCEPTION 'observation reason requires a published catalog version';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER observation_reason_guard
  BEFORE INSERT OR UPDATE OR DELETE ON status_observation_reasons
  FOR EACH ROW EXECUTE FUNCTION guard_observation_reason();
CREATE INDEX status_observation_reasons_tenant_idx
  ON status_observation_reasons(workspace_id, observation_id);

CREATE TABLE issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  observation_id uuid NOT NULL UNIQUE,
  observation_status text NOT NULL DEFAULT 'ISSUE' CHECK (observation_status = 'ISSUE'),
  status text NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'VERIFIED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  client_version integer NOT NULL DEFAULT 1 CHECK (client_version > 0 AND client_version <= version),
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  assigned_to uuid REFERENCES users(id) ON DELETE RESTRICT,
  observed_at timestamptz,
  observed_date date NOT NULL,
  time_precision text NOT NULL CHECK (time_precision IN ('DATE', 'TIMESTAMP')),
  due_at timestamptz,
  resolved_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id, promotion_id, revision_id, store_id, observation_id),
  FOREIGN KEY (workspace_id, promotion_id, revision_id, store_id)
    REFERENCES promotion_revision_stores(workspace_id, promotion_id, promotion_revision_id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (observation_id, workspace_id, promotion_id, revision_id, store_id, observation_status)
    REFERENCES status_observations(id, workspace_id, promotion_id, revision_id, store_id, status) ON DELETE RESTRICT,
  CHECK ((time_precision = 'DATE' AND observed_at IS NULL) OR
         (time_precision = 'TIMESTAMP' AND observed_at IS NOT NULL)),
  CHECK ((status IN ('OPEN', 'IN_PROGRESS') AND resolved_at IS NULL AND verified_at IS NULL) OR
         (status = 'RESOLVED' AND resolved_at IS NOT NULL AND verified_at IS NULL) OR
         (status = 'VERIFIED' AND resolved_at IS NOT NULL AND verified_at IS NOT NULL))
);
CREATE INDEX issues_workspace_promotion_idx ON issues(workspace_id, promotion_id, created_at DESC);

CREATE TABLE issue_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  observation_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  event_type text NOT NULL CHECK (event_type IN (
    'CREATED', 'STATUS_CHANGED', 'ASSIGNED', 'DUE_DATE_CHANGED',
    'ACTION_TAKEN', 'PROPOSED_SOLUTION', 'CAUSE_CONFIRMED'
  )),
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('CLIENT', 'AGENCY')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  visibility text NOT NULL CHECK (visibility IN ('CLIENT', 'AGENCY_INTERNAL')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  CHECK (event_type <> 'STATUS_CHANGED' OR visibility = 'CLIENT'),
  UNIQUE (issue_id, version),
  FOREIGN KEY (issue_id, workspace_id, promotion_id, revision_id, store_id, observation_id)
    REFERENCES issues(id, workspace_id, promotion_id, revision_id, store_id, observation_id) ON DELETE RESTRICT
);
CREATE INDEX issue_events_timeline_idx ON issue_events(issue_id, occurred_at, id);

CREATE FUNCTION reject_issue_event_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'issue events are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER issue_events_immutable
  BEFORE UPDATE OR DELETE ON issue_events
  FOR EACH ROW EXECUTE FUNCTION reject_issue_event_mutation();

CREATE FUNCTION guard_issue_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'issues are append-only aggregates'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'OPEN' OR NEW.version <> 1 OR NEW.client_version <> 1 OR NEW.resolved_at IS NOT NULL OR NEW.verified_at IS NOT NULL THEN
      RAISE EXCEPTION 'issues must start OPEN at version 1';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM status_observations observation
       WHERE observation.id = NEW.observation_id
         AND observation.workspace_id = NEW.workspace_id
         AND observation.promotion_id = NEW.promotion_id
         AND observation.revision_id = NEW.revision_id
         AND observation.store_id = NEW.store_id
         AND observation.status = 'ISSUE'
         AND observation.observed_at IS NOT DISTINCT FROM NEW.observed_at
         AND observation.observed_date = NEW.observed_date
         AND observation.time_precision = NEW.time_precision
    ) THEN RAISE EXCEPTION 'issue must preserve the exact source observation time'; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id, NEW.store_id, NEW.observation_id,
         NEW.observation_status, NEW.created_by, NEW.observed_at, NEW.observed_date, NEW.time_precision, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id, OLD.store_id, OLD.observation_id,
         OLD.observation_status, OLD.created_by, OLD.observed_at, OLD.observed_date, OLD.time_precision, OLD.created_at) THEN
    RAISE EXCEPTION 'issue identity and observed time are immutable';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'issue version must increase by one'; END IF;
  IF NEW.client_version NOT IN (OLD.client_version, OLD.client_version + 1) THEN
    RAISE EXCEPTION 'invalid client issue version';
  END IF;
  IF (NEW.status IS DISTINCT FROM OLD.status AND
      (NEW.assigned_to IS DISTINCT FROM OLD.assigned_to OR NEW.due_at IS DISTINCT FROM OLD.due_at))
     OR (NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND NEW.due_at IS DISTINCT FROM OLD.due_at) THEN
    RAISE EXCEPTION 'one issue command may change only one lifecycle field';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'OPEN' AND NEW.status = 'IN_PROGRESS') OR
    (OLD.status = 'IN_PROGRESS' AND NEW.status = 'RESOLVED') OR
    (OLD.status = 'RESOLVED' AND NEW.status = 'VERIFIED')
  ) THEN RAISE EXCEPTION 'invalid issue status transition'; END IF;
  IF NEW.resolved_at IS DISTINCT FROM OLD.resolved_at AND
     NOT (OLD.status = 'IN_PROGRESS' AND NEW.status = 'RESOLVED' AND NEW.resolved_at IS NOT NULL) THEN
    RAISE EXCEPTION 'resolved_at is set only when resolving an issue';
  END IF;
  IF NEW.verified_at IS DISTINCT FROM OLD.verified_at AND
     NOT (OLD.status = 'RESOLVED' AND NEW.status = 'VERIFIED' AND NEW.verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'verified_at is set only when verifying an issue';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER issue_guard BEFORE INSERT OR UPDATE OR DELETE ON issues
  FOR EACH ROW EXECUTE FUNCTION guard_issue_mutation();

CREATE FUNCTION require_issue_event_for_version() RETURNS trigger AS $$
DECLARE expected_event_type text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    expected_event_type := 'CREATED';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    expected_event_type := 'STATUS_CHANGED';
  ELSIF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
    expected_event_type := 'ASSIGNED';
  ELSIF NEW.due_at IS DISTINCT FROM OLD.due_at THEN
    expected_event_type := 'DUE_DATE_CHANGED';
  ELSE
    expected_event_type := NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM issue_events event
     WHERE event.issue_id = NEW.id AND event.workspace_id = NEW.workspace_id
       AND event.promotion_id = NEW.promotion_id AND event.revision_id = NEW.revision_id
       AND event.store_id = NEW.store_id AND event.observation_id = NEW.observation_id
       AND event.version = NEW.version
       AND (TG_OP = 'INSERT' AND event.visibility = 'CLIENT' OR
            TG_OP = 'UPDATE' AND NEW.client_version = OLD.client_version +
              CASE WHEN event.visibility = 'CLIENT' THEN 1 ELSE 0 END)
       AND (event.event_type = expected_event_type OR
            (TG_OP = 'UPDATE' AND expected_event_type IS NULL
             AND event.event_type IN ('ACTION_TAKEN', 'PROPOSED_SOLUTION', 'CAUSE_CONFIRMED')))
  ) THEN RAISE EXCEPTION 'issue mutation requires a matching audit event'; END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER issue_event_required
  AFTER INSERT OR UPDATE ON issues DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_issue_event_for_version();
