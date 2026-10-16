ALTER TABLE promotion_revision_stores ADD CONSTRAINT revision_store_tenant_identity
  UNIQUE (workspace_id, promotion_id, promotion_revision_id, store_id);

CREATE TABLE status_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE RESTRICT,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_system text NOT NULL CHECK (length(source_system) BETWEEN 1 AND 80),
  mapping_snapshot jsonb NOT NULL CHECK (jsonb_typeof(mapping_snapshot) = 'object'),
  mapping_version integer NOT NULL CHECK (mapping_version = 1),
  parsing_snapshot jsonb NOT NULL CHECK (jsonb_typeof(parsing_snapshot) = 'object'),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'PREVIEW' CHECK (status IN ('PREVIEW', 'COMMITTED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  sealed boolean NOT NULL DEFAULT false,
  committed_at timestamptz,
  committed_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  commit_key uuid,
  acknowledgement text CHECK (length(acknowledgement) BETWEEN 10 AND 2000),
  inserted_count integer NOT NULL DEFAULT 0 CHECK (inserted_count BETWEEN 0 AND 1000),
  duplicate_count integer NOT NULL DEFAULT 0 CHECK (duplicate_count BETWEEN 0 AND 1000),
  UNIQUE (id, workspace_id),
  UNIQUE (workspace_id, commit_key),
  CHECK ((status = 'PREVIEW' AND committed_at IS NULL AND committed_by IS NULL AND commit_key IS NULL)
      OR (status = 'COMMITTED' AND committed_at IS NOT NULL AND committed_by IS NOT NULL AND commit_key IS NOT NULL AND sealed))
);
CREATE INDEX status_import_batches_workspace_idx ON status_import_batches(workspace_id, received_at DESC, id);

CREATE TABLE status_import_rows (
  batch_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  row_no integer NOT NULL CHECK (row_no BETWEEN 2 AND 1001),
  feedback jsonb NOT NULL CHECK (jsonb_typeof(feedback) = 'object'),
  PRIMARY KEY (batch_id, row_no),
  UNIQUE (batch_id, workspace_id, row_no),
  FOREIGN KEY (batch_id, workspace_id) REFERENCES status_import_batches(id, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE status_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  row_no integer NOT NULL,
  source_system text NOT NULL CHECK (length(source_system) BETWEEN 1 AND 80),
  source_record_id text CHECK (length(source_record_id) BETWEEN 1 AND 160),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  dedup_key text NOT NULL CHECK (length(dedup_key) BETWEEN 1 AND 200),
  source_status text NOT NULL CHECK (length(source_status) BETWEEN 1 AND 100),
  status text NOT NULL CHECK (status IN ('OK', 'PARTIAL', 'ISSUE', 'UNKNOWN', 'NOT_APPLICABLE')),
  observed_at timestamptz,
  observed_date date NOT NULL,
  time_precision text NOT NULL CHECK (time_precision IN ('DATE', 'TIMESTAMP')),
  original_time text NOT NULL CHECK (length(original_time) BETWEEN 1 AND 100),
  original_timezone text,
  revision_known boolean NOT NULL,
  reason_code text CHECK (length(reason_code) <= 160),
  reason_text text CHECK (length(reason_text) <= 4000),
  evidence_url text CHECK (length(evidence_url) <= 2000 AND evidence_url ~ '^https?://'),
  received_at timestamptz NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, source_system, dedup_key),
  UNIQUE (workspace_id, source_system, source_record_id),
  UNIQUE (batch_id, row_no),
  FOREIGN KEY (workspace_id, promotion_id, revision_id, store_id)
    REFERENCES promotion_revision_stores(workspace_id, promotion_id, promotion_revision_id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (batch_id, workspace_id, row_no)
    REFERENCES status_import_rows(batch_id, workspace_id, row_no) ON DELETE RESTRICT,
  CHECK ((time_precision = 'DATE' AND observed_at IS NULL AND original_timezone IS NULL)
      OR (time_precision = 'TIMESTAMP' AND observed_at IS NOT NULL AND original_timezone IS NOT NULL))
);
CREATE INDEX status_observations_latest_idx
  ON status_observations(workspace_id, promotion_id, revision_id, store_id, observed_date DESC, observed_at DESC);

CREATE FUNCTION guard_status_import_batch() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'import batches are immutable'; END IF;
  IF NOT OLD.sealed AND NEW.sealed AND (to_jsonb(NEW) - 'sealed') = (to_jsonb(OLD) - 'sealed') THEN RETURN NEW; END IF;
  IF OLD.sealed AND NEW.sealed AND OLD.status = 'PREVIEW' AND NEW.status = 'COMMITTED'
     AND NEW.version = OLD.version + 1
     AND (to_jsonb(NEW) - ARRAY['status','version','committed_at','committed_by','commit_key','acknowledgement','inserted_count','duplicate_count'])
       = (to_jsonb(OLD) - ARRAY['status','version','committed_at','committed_by','commit_key','acknowledgement','inserted_count','duplicate_count']) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'import snapshot and committed batches are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER status_import_batch_guard BEFORE UPDATE OR DELETE ON status_import_batches
  FOR EACH ROW EXECUTE FUNCTION guard_status_import_batch();

CREATE FUNCTION guard_status_import_row() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'import rows are append-only'; END IF;
  PERFORM 1 FROM status_import_batches WHERE id = NEW.batch_id AND workspace_id = NEW.workspace_id AND NOT sealed FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'import preview is sealed'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER status_import_row_guard BEFORE INSERT OR UPDATE OR DELETE ON status_import_rows
  FOR EACH ROW EXECUTE FUNCTION guard_status_import_row();

CREATE FUNCTION guard_status_observation() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'observations are append-only'; END IF;
  PERFORM 1 FROM status_import_batches WHERE id = NEW.batch_id AND workspace_id = NEW.workspace_id
    AND source_system = NEW.source_system AND received_at = NEW.received_at AND status = 'PREVIEW' AND sealed FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'observation requires sealed preview'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER status_observation_guard BEFORE INSERT OR UPDATE OR DELETE ON status_observations
  FOR EACH ROW EXECUTE FUNCTION guard_status_observation();

CREATE FUNCTION require_committed_status_import() RETURNS trigger AS $$
BEGIN
  PERFORM 1 FROM status_import_batches WHERE id = NEW.batch_id AND status = 'COMMITTED';
  IF NOT FOUND THEN RAISE EXCEPTION 'observations require atomic batch commit'; END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER status_observation_commit AFTER INSERT ON status_observations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_committed_status_import();