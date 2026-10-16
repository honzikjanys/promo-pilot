CREATE TABLE export_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_key text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE export_profile_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES export_profiles(id) ON DELETE RESTRICT,
  version_no integer NOT NULL CHECK (version_no > 0),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  format text NOT NULL CHECK (format = 'XLSX'),
  sheet_names jsonb NOT NULL CHECK (jsonb_typeof(sheet_names) = 'array'),
  profile_definition jsonb NOT NULL CHECK (jsonb_typeof(profile_definition) = 'object'),
  capabilities jsonb NOT NULL CHECK (jsonb_typeof(capabilities) = 'object'),
  verified boolean NOT NULL,
  available boolean NOT NULL,
  generatable boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_id, version_no),
  UNIQUE (id, profile_id),
  CHECK (NOT generatable OR (available AND verified))
);

CREATE FUNCTION reject_export_profile_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'export profiles and versions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER export_profiles_immutable
  BEFORE UPDATE OR DELETE ON export_profiles
  FOR EACH ROW EXECUTE FUNCTION reject_export_profile_mutation();

CREATE TRIGGER export_profile_versions_immutable
  BEFORE UPDATE OR DELETE ON export_profile_versions
  FOR EACH ROW EXECUTE FUNCTION reject_export_profile_mutation();

INSERT INTO export_profiles (profile_key, display_name)
VALUES
  ('PROMOPILOT_CANONICAL', 'PromoPilot kanonický XLSX'),
  ('REFERENCE_PROMOPLAN_UNVERIFIED', 'Referenční promoplán — neověřený')
ON CONFLICT (profile_key) DO NOTHING;

INSERT INTO export_profile_versions
  (profile_id, version_no, schema_version, format, sheet_names, profile_definition, capabilities,
   verified, available, generatable)
SELECT profile.id, 1, 1, 'XLSX',
       '["Promotion Revision", "Store Snapshot"]'::jsonb,
       '{"sheets":[{"name":"Promotion Revision","columns":[{"key":"promotion_id","type":"text"},{"key":"revision_id","type":"text"},{"key":"revision_no","type":"text"},{"key":"promotion_code","type":"text"},{"key":"operation","type":"text"},{"key":"reason","type":"text"},{"key":"title","type":"text"},{"key":"product_name","type":"text"},{"key":"promotion_type","type":"text"},{"key":"start_date","type":"text"},{"key":"end_date","type":"text"},{"key":"revision_snapshot_json","type":"text"},{"key":"questionnaire_mode","type":"text"},{"key":"questionnaire_version_id","type":"text"},{"key":"questionnaire_schema_version","type":"text"},{"key":"questionnaire_content_hash","type":"text"},{"key":"questionnaire_snapshot_json","type":"text"}]},{"name":"Store Snapshot","columns":[{"key":"promotion_id","type":"text"},{"key":"revision_id","type":"text"},{"key":"chain_id","type":"text"},{"key":"chain_code","type":"text"},{"key":"store_id","type":"text"},{"key":"store_code","type":"text"},{"key":"store_name","type":"text"},{"key":"street","type":"text"},{"key":"city","type":"text"},{"key":"is_active_at_action","type":"boolean"},{"key":"is_serviceable_at_action","type":"boolean"}]}]}'::jsonb,
      '{"operations":["CREATE","CHANGE","CANCEL"],"storeSnapshot":"normalized-second-sheet-only","revisionSnapshot":"allowlisted-metadata-without-stores","questionnaire":"frozen-json-text","questionnaireMetadata":"nonempty-blocked","attachments":"not-included","externalMapping":"none","maxStores":10000,"maxCellUtf16":32767,"maxArtifactBytes":10485760,"maxTextBytes":10485760,"revisionsPerBatch":1}'::jsonb,
       true, true, true
  FROM export_profiles profile
 WHERE profile.profile_key = 'PROMOPILOT_CANONICAL'
ON CONFLICT (profile_id, version_no) DO NOTHING;

INSERT INTO export_profile_versions
  (profile_id, version_no, schema_version, format, sheet_names, profile_definition, capabilities,
   verified, available, generatable)
SELECT profile.id, 1, 1, 'XLSX', '[]'::jsonb,
       '{}'::jsonb,
       '{"contract":"unverified","operations":[],"externalMapping":"not-confirmed"}'::jsonb,
       false, false, false
  FROM export_profiles profile
 WHERE profile.profile_key = 'REFERENCE_PROMOPLAN_UNVERIFIED'
ON CONFLICT (profile_id, version_no) DO NOTHING;

CREATE TABLE export_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE RESTRICT,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  profile_version_id uuid NOT NULL REFERENCES export_profile_versions(id) ON DELETE RESTRICT,
  operation text NOT NULL CHECK (operation IN ('CREATE', 'CHANGE', 'CANCEL')),
  requesting_actor_id uuid NOT NULL,
  requesting_actor_role text NOT NULL DEFAULT 'agency_coordinator'
    CHECK (requesting_actor_role = 'agency_coordinator'),
  status text NOT NULL DEFAULT 'GENERATED'
    CHECK (status IN ('GENERATED', 'DOWNLOADED', 'UPLOAD_CONFIRMED', 'FAILED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  downloaded_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by uuid,
  confirmed_by_role text,
  confirmation_note text,
  confirmation_reference text,
  artifact_filename text NOT NULL,
  artifact_mime_type text NOT NULL,
  artifact_bytes bytea NOT NULL,
  artifact_sha256 char(64) NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  sealed boolean NOT NULL DEFAULT false,
  UNIQUE (id, workspace_id),
  UNIQUE (id, revision_id),
  UNIQUE (id, workspace_id, promotion_id, revision_id, operation),
  FOREIGN KEY (revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (requesting_actor_id, requesting_actor_role)
    REFERENCES agency_memberships(user_id, role) ON DELETE RESTRICT,
  FOREIGN KEY (confirmed_by, confirmed_by_role)
    REFERENCES agency_memberships(user_id, role) ON DELETE RESTRICT,
  CHECK (artifact_mime_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  CHECK (octet_length(artifact_bytes) BETWEEN 1 AND 10485760),
  CHECK (artifact_sha256 = encode(sha256(artifact_bytes), 'hex')),
  CHECK (length(confirmation_note) <= 2000 AND length(confirmation_reference) <= 160),
  CHECK ((status = 'GENERATED' AND downloaded_at IS NULL AND confirmed_at IS NULL
          AND confirmed_by IS NULL AND confirmed_by_role IS NULL)
      OR (status = 'DOWNLOADED' AND downloaded_at IS NOT NULL AND confirmed_at IS NULL
          AND confirmed_by IS NULL AND confirmed_by_role IS NULL)
      OR (status = 'UPLOAD_CONFIRMED' AND downloaded_at IS NOT NULL AND confirmed_at IS NOT NULL
          AND confirmed_by IS NOT NULL AND confirmed_by_role = 'agency_coordinator')
      OR status = 'FAILED')
);

CREATE INDEX export_batches_workspace_created_idx
  ON export_batches(workspace_id, created_at DESC);
CREATE INDEX export_batches_revision_idx
  ON export_batches(revision_id, created_at DESC);

CREATE TABLE export_batch_items (
  batch_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('CREATE', 'CHANGE', 'CANCEL')),
  UNIQUE (batch_id, revision_id),
  FOREIGN KEY (batch_id, workspace_id)
    REFERENCES export_batches(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (batch_id, workspace_id, promotion_id, revision_id, operation)
    REFERENCES export_batches(id, workspace_id, promotion_id, revision_id, operation) ON DELETE RESTRICT,
  FOREIGN KEY (revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE export_batch_item_stores (
  batch_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  PRIMARY KEY (batch_id, store_id),
  FOREIGN KEY (batch_id, revision_id)
    REFERENCES export_batch_items(batch_id, revision_id) ON DELETE RESTRICT,
  FOREIGN KEY (revision_id, store_id)
    REFERENCES promotion_revision_stores(promotion_revision_id, store_id) ON DELETE RESTRICT
);

CREATE FUNCTION guard_export_batch_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'export batches are immutable';
  END IF;
  IF NOT OLD.sealed AND NEW.sealed
     AND (to_jsonb(NEW) - 'sealed') = (to_jsonb(OLD) - 'sealed') THEN
    RETURN NEW;
  END IF;
  IF NOT OLD.sealed OR NEW.sealed IS DISTINCT FROM OLD.sealed THEN
    RAISE EXCEPTION 'export batch seal is immutable';
  END IF;
  IF OLD.status = 'GENERATED' AND NEW.status = 'DOWNLOADED'
     AND NEW.downloaded_at IS NOT NULL
     AND ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id,
             NEW.profile_version_id, NEW.operation, NEW.requesting_actor_id,
             NEW.requesting_actor_role, NEW.created_at, NEW.confirmed_at, NEW.confirmed_by,
             NEW.confirmed_by_role, NEW.confirmation_note, NEW.confirmation_reference,
             NEW.artifact_filename, NEW.artifact_mime_type, NEW.artifact_bytes,
             NEW.artifact_sha256)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id,
             OLD.profile_version_id, OLD.operation, OLD.requesting_actor_id,
             OLD.requesting_actor_role, OLD.created_at, OLD.confirmed_at, OLD.confirmed_by,
             OLD.confirmed_by_role, OLD.confirmation_note, OLD.confirmation_reference,
             OLD.artifact_filename, OLD.artifact_mime_type, OLD.artifact_bytes,
             OLD.artifact_sha256) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'DOWNLOADED' AND NEW.status = 'UPLOAD_CONFIRMED'
     AND NEW.downloaded_at IS NOT DISTINCT FROM OLD.downloaded_at
     AND NEW.confirmed_at IS NOT NULL AND NEW.confirmed_by IS NOT NULL
     AND NEW.confirmed_by_role = 'agency_coordinator'
     AND ROW(NEW.id, NEW.workspace_id, NEW.promotion_id, NEW.revision_id,
             NEW.profile_version_id, NEW.operation, NEW.requesting_actor_id,
             NEW.requesting_actor_role, NEW.created_at, NEW.downloaded_at,
             NEW.artifact_filename, NEW.artifact_mime_type, NEW.artifact_bytes,
             NEW.artifact_sha256)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.workspace_id, OLD.promotion_id, OLD.revision_id,
             OLD.profile_version_id, OLD.operation, OLD.requesting_actor_id,
             OLD.requesting_actor_role, OLD.created_at, OLD.downloaded_at,
             OLD.artifact_filename, OLD.artifact_mime_type, OLD.artifact_bytes,
             OLD.artifact_sha256) THEN
    PERFORM 1 FROM agency_workspace_assignments assignment
      JOIN agency_memberships membership ON membership.user_id = assignment.coordinator_user_id
       AND membership.role = assignment.coordinator_role
      WHERE assignment.workspace_id = OLD.workspace_id
        AND assignment.coordinator_user_id = NEW.confirmed_by
        AND membership.role = 'agency_coordinator'
      FOR SHARE OF assignment, membership;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'export confirmation requires assigned coordinator';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'export batch state or artifact is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER export_batches_immutable
  BEFORE UPDATE OR DELETE ON export_batches
  FOR EACH ROW EXECUTE FUNCTION guard_export_batch_mutation();

CREATE FUNCTION reject_export_batch_item_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'export batch items are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER export_batch_items_immutable
  BEFORE UPDATE OR DELETE ON export_batch_items
  FOR EACH ROW EXECUTE FUNCTION reject_export_batch_item_mutation();

CREATE TRIGGER export_batch_item_stores_immutable
  BEFORE UPDATE OR DELETE ON export_batch_item_stores
  FOR EACH ROW EXECUTE FUNCTION reject_export_batch_item_mutation();

CREATE FUNCTION guard_export_batch_creation() RETURNS trigger AS $$
BEGIN
  IF NEW.status <> 'GENERATED' OR NEW.sealed
     OR NEW.confirmation_note IS NOT NULL OR NEW.confirmation_reference IS NOT NULL THEN
    RAISE EXCEPTION 'export batch must start GENERATED and unsealed';
  END IF;
  PERFORM 1 FROM promotions
    WHERE id = NEW.promotion_id AND workspace_id = NEW.workspace_id
      AND accepted_revision_id = NEW.revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requires effective accepted revision';
  END IF;
  PERFORM 1 FROM agency_acceptances acceptance
    JOIN approval_requests approval
      ON approval.revision_id = acceptance.revision_id
     AND approval.promotion_id = acceptance.promotion_id
     AND approval.workspace_id = acceptance.workspace_id
    JOIN promotion_revisions revision ON revision.id = acceptance.revision_id
    WHERE acceptance.workspace_id = NEW.workspace_id
      AND acceptance.promotion_id = NEW.promotion_id
      AND acceptance.revision_id = NEW.revision_id
      AND acceptance.status = 'ACCEPTED' AND approval.status = 'APPROVED'
      AND revision.revision_operation = NEW.operation AND revision.store_snapshot_sealed
    FOR UPDATE OF acceptance;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requires approved accepted exact operation';
  END IF;
  PERFORM 1 FROM agency_workspace_assignments assignment
    JOIN agency_memberships membership
      ON membership.user_id = assignment.coordinator_user_id
     AND membership.role = assignment.coordinator_role
    WHERE assignment.workspace_id = NEW.workspace_id
      AND assignment.coordinator_user_id = NEW.requesting_actor_id
      AND membership.role = 'agency_coordinator'
    FOR SHARE OF assignment, membership;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export requires assigned coordinator';
  END IF;
  PERFORM 1 FROM export_profile_versions version
    JOIN export_profiles profile ON profile.id = version.profile_id
    WHERE version.id = NEW.profile_version_id
      AND profile.profile_key = 'PROMOPILOT_CANONICAL' AND version.version_no = 1
      AND version.verified AND version.available AND version.generatable
      AND version.capabilities->'operations' ? NEW.operation;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export profile is not supported';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER export_batches_creation
  BEFORE INSERT ON export_batches
  FOR EACH ROW EXECUTE FUNCTION guard_export_batch_creation();

CREATE FUNCTION guard_export_child_insert() RETURNS trigger AS $$
DECLARE batch_sealed boolean;
BEGIN
  SELECT sealed INTO batch_sealed FROM export_batches WHERE id = NEW.batch_id FOR UPDATE;
  IF batch_sealed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'export batch is sealed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER export_items_insert_guard BEFORE INSERT ON export_batch_items
  FOR EACH ROW EXECUTE FUNCTION guard_export_child_insert();
CREATE TRIGGER export_stores_insert_guard BEFORE INSERT ON export_batch_item_stores
  FOR EACH ROW EXECUTE FUNCTION guard_export_child_insert();

CREATE FUNCTION validate_export_batch_complete() RETURNS trigger AS $$
DECLARE batch export_batches%ROWTYPE;
DECLARE store_count integer;
BEGIN
  SELECT * INTO batch FROM export_batches WHERE id = NEW.id;
  IF NOT batch.sealed OR NOT EXISTS (
    SELECT 1 FROM export_batch_items WHERE batch_id = batch.id
      AND workspace_id = batch.workspace_id AND promotion_id = batch.promotion_id
      AND revision_id = batch.revision_id AND operation = batch.operation
  ) THEN
    RAISE EXCEPTION 'export batch requires sealed exact item';
  END IF;
  SELECT count(*) INTO store_count FROM promotion_revision_stores
    WHERE promotion_revision_id = batch.revision_id;
  IF store_count NOT BETWEEN 1 AND 10000 OR store_count <> (
    SELECT count(*) FROM export_batch_item_stores WHERE batch_id = batch.id
  ) THEN
    RAISE EXCEPTION 'export batch requires full frozen stores';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER export_batches_complete
  AFTER INSERT OR UPDATE ON export_batches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_export_batch_complete();