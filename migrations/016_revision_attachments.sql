-- Bytes and metadata are append-only. Removing a draft link does not erase the artifact.
CREATE TABLE promotion_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 160),
  mime_type text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg')),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 5242880),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea NOT NULL CHECK (octet_length(bytes) = byte_size),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, promotion_id, workspace_id),
  FOREIGN KEY (promotion_id, workspace_id) REFERENCES promotions(id, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE promotion_revision_attachments (
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  PRIMARY KEY (revision_id, attachment_id),
  FOREIGN KEY (revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (attachment_id, promotion_id, workspace_id)
    REFERENCES promotion_attachments(id, promotion_id, workspace_id) ON DELETE RESTRICT
);

CREATE INDEX promotion_revision_attachments_attachment_idx
  ON promotion_revision_attachments(attachment_id, promotion_id, workspace_id);

CREATE FUNCTION reject_attachment_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'attachment artifacts are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER promotion_attachments_immutable BEFORE UPDATE OR DELETE ON promotion_attachments
  FOR EACH ROW EXECUTE FUNCTION reject_attachment_mutation();

CREATE FUNCTION guard_revision_attachment_mutation() RETURNS trigger AS $$
DECLARE
  link_row promotion_revision_attachments%ROWTYPE;
  current_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'attachment links cannot be updated';
  END IF;
  IF TG_OP = 'DELETE' THEN link_row := OLD; ELSE link_row := NEW; END IF;
  SELECT current_revision_id INTO current_id FROM promotions
   WHERE id = link_row.promotion_id AND workspace_id = link_row.workspace_id FOR UPDATE;
  IF NOT FOUND OR current_id IS DISTINCT FROM link_row.revision_id OR EXISTS (
    SELECT 1 FROM approval_requests
     WHERE revision_id = link_row.revision_id AND promotion_id = link_row.promotion_id
       AND workspace_id = link_row.workspace_id
  ) THEN
    RAISE EXCEPTION 'attachment links require current unsubmitted draft';
  END IF;
  IF TG_OP = 'INSERT' AND (SELECT count(*) FROM promotion_revision_attachments
    WHERE revision_id = link_row.revision_id) >= 10 THEN
    RAISE EXCEPTION 'attachment limit exceeded';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER promotion_revision_attachments_guard
  BEFORE INSERT OR UPDATE OR DELETE ON promotion_revision_attachments
  FOR EACH ROW EXECUTE FUNCTION guard_revision_attachment_mutation();

-- A direct approval insert must serialize with link edits just like the service does.
CREATE FUNCTION lock_attachment_revision_before_submit() RETURNS trigger AS $$
BEGIN
  PERFORM 1 FROM promotions
   WHERE id = NEW.promotion_id AND workspace_id = NEW.workspace_id
   FOR UPDATE;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER approval_requests_attachment_lock
  BEFORE INSERT ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION lock_attachment_revision_before_submit();

-- Copy references only after the pointer has advanced, never mutate the old revision.
CREATE FUNCTION copy_revision_attachment_links() RETURNS trigger AS $$
DECLARE
  source_id uuid;
  operation text;
BEGIN
  IF NEW.current_revision_id IS NULL OR NEW.current_revision_id IS NOT DISTINCT FROM OLD.current_revision_id
     OR OLD.current_revision_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT revision_operation INTO operation FROM promotion_revisions
   WHERE id = NEW.current_revision_id AND promotion_id = NEW.id AND workspace_id = NEW.workspace_id;
  source_id := CASE WHEN operation = 'CANCEL' THEN NEW.accepted_revision_id ELSE OLD.current_revision_id END;
  INSERT INTO promotion_revision_attachments (workspace_id, promotion_id, revision_id, attachment_id)
    SELECT workspace_id, promotion_id, NEW.current_revision_id, attachment_id
      FROM promotion_revision_attachments
     WHERE revision_id = source_id AND promotion_id = NEW.id AND workspace_id = NEW.workspace_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER promotions_copy_revision_attachment_links
  AFTER UPDATE OF current_revision_id ON promotions
  FOR EACH ROW EXECUTE FUNCTION copy_revision_attachment_links();
