ALTER TABLE store_panel_revisions
  ADD COLUMN IF NOT EXISTS sealed_at timestamptz;

DROP TRIGGER IF EXISTS store_panel_revisions_immutable ON store_panel_revisions;
DROP TRIGGER IF EXISTS store_panel_revision_stores_immutable ON store_panel_revision_stores;
DROP TRIGGER IF EXISTS store_panel_revisions_sealed_before_commit ON store_panel_revisions;
DROP TRIGGER IF EXISTS store_panel_revisions_current_before_commit ON store_panel_revisions;
DROP TRIGGER IF EXISTS store_panels_current_revision_guard ON store_panels;
DROP TRIGGER IF EXISTS store_panels_current_revision_valid_before_commit ON store_panels;

UPDATE store_panel_revisions
   SET sealed_at = created_at
 WHERE sealed_at IS NULL;

CREATE OR REPLACE FUNCTION guard_store_panel_revision_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'store panel revisions are immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'store panel revisions must be sealed after insertion';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.sealed_at IS NOT NULL OR NEW.sealed_at IS NULL
     OR ROW(NEW.id, NEW.panel_id, NEW.workspace_id, NEW.revision_no, NEW.panel_name,
            NEW.created_by, NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.id, OLD.panel_id, OLD.workspace_id, OLD.revision_no, OLD.panel_name,
            OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'store panel revisions are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER store_panel_revisions_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON store_panel_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_store_panel_revision_mutation();

CREATE OR REPLACE FUNCTION require_sealed_store_panel_revision() RETURNS trigger AS $$
DECLARE
  revision_sealed_at timestamptz;
BEGIN
  SELECT sealed_at INTO revision_sealed_at
    FROM store_panel_revisions
   WHERE id = NEW.id;
  IF NOT FOUND OR revision_sealed_at IS NULL THEN
    RAISE EXCEPTION 'store panel revisions must be sealed before commit';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER store_panel_revisions_sealed_before_commit
  AFTER INSERT OR UPDATE ON store_panel_revisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_sealed_store_panel_revision();

CREATE OR REPLACE FUNCTION guard_store_panel_revision_store_mutation() RETURNS trigger AS $$
DECLARE
  target_revision_ids uuid[];
  revision_row record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    target_revision_ids := ARRAY[NEW.panel_revision_id];
  ELSIF TG_OP = 'DELETE' THEN
    target_revision_ids := ARRAY[OLD.panel_revision_id];
  ELSE
    target_revision_ids := ARRAY[OLD.panel_revision_id, NEW.panel_revision_id];
  END IF;

  FOR revision_row IN
    SELECT id, sealed_at
      FROM store_panel_revisions
     WHERE id = ANY(target_revision_ids)
     ORDER BY id
     FOR UPDATE
  LOOP
    IF revision_row.sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'store panel revision members are immutable';
    END IF;
  END LOOP;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER store_panel_revision_stores_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON store_panel_revision_stores
  FOR EACH ROW EXECUTE FUNCTION guard_store_panel_revision_store_mutation();

CREATE OR REPLACE FUNCTION guard_store_panel_current_revision() RETURNS trigger AS $$
DECLARE
  old_revision_no integer;
  new_revision_no integer;
  new_revision_sealed_at timestamptz;
BEGIN
  IF NEW.current_revision_id IS NOT DISTINCT FROM OLD.current_revision_id THEN
    IF NEW.name IS DISTINCT FROM OLD.name THEN
      RAISE EXCEPTION 'store panel name changes require a new revision';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.current_revision_id IS NULL THEN
    old_revision_no := 0;
  ELSE
    SELECT revision_no INTO old_revision_no
      FROM store_panel_revisions
     WHERE id = OLD.current_revision_id AND panel_id = OLD.id AND workspace_id = OLD.workspace_id;
  END IF;

  SELECT revision_no, sealed_at INTO new_revision_no, new_revision_sealed_at
    FROM store_panel_revisions
   WHERE id = NEW.current_revision_id AND panel_id = NEW.id AND workspace_id = NEW.workspace_id;

  IF new_revision_no IS NULL OR new_revision_sealed_at IS NULL
     OR new_revision_no <> old_revision_no + 1 THEN
    RAISE EXCEPTION 'store panel current revision must advance by one';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER store_panels_current_revision_guard
  BEFORE UPDATE OF current_revision_id, name ON store_panels
  FOR EACH ROW EXECUTE FUNCTION guard_store_panel_current_revision();

CREATE OR REPLACE FUNCTION require_valid_store_panel_current_revision() RETURNS trigger AS $$
DECLARE
  panel_row record;
  current_revision_no integer;
  highest_revision_no integer;
  revision_sealed_at timestamptz;
BEGIN
  SELECT id, workspace_id, current_revision_id
    INTO panel_row
    FROM store_panels
   WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF panel_row.current_revision_id IS NULL THEN
    RAISE EXCEPTION 'store panel must have a current revision before commit';
  END IF;

  SELECT revision_no, sealed_at
    INTO current_revision_no, revision_sealed_at
    FROM store_panel_revisions
   WHERE id = panel_row.current_revision_id
     AND panel_id = panel_row.id
     AND workspace_id = panel_row.workspace_id;
  IF current_revision_no IS NULL OR revision_sealed_at IS NULL THEN
    RAISE EXCEPTION 'store panel current revision must exist in the same workspace and be sealed';
  END IF;

  SELECT max(revision_no)
    INTO highest_revision_no
    FROM store_panel_revisions
   WHERE panel_id = panel_row.id AND workspace_id = panel_row.workspace_id;

  IF TG_OP = 'INSERT' THEN
    IF current_revision_no <> 1 OR highest_revision_no <> 1 THEN
      RAISE EXCEPTION 'store panel must start at revision 1';
    END IF;
  ELSE
    IF current_revision_no IS DISTINCT FROM highest_revision_no THEN
      RAISE EXCEPTION 'store panel current revision must be the latest revision';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER store_panels_current_revision_valid_before_commit
  AFTER INSERT OR UPDATE ON store_panels
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_valid_store_panel_current_revision();

CREATE OR REPLACE FUNCTION require_current_store_panel_revision() RETURNS trigger AS $$
DECLARE
  current_revision_id uuid;
BEGIN
  SELECT panel.current_revision_id INTO current_revision_id
    FROM store_panels AS panel
   WHERE panel.id = NEW.panel_id AND panel.workspace_id = NEW.workspace_id;
  IF NOT FOUND OR current_revision_id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'store panel revision must be current before commit';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER store_panel_revisions_current_before_commit
  AFTER INSERT OR UPDATE ON store_panel_revisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_current_store_panel_revision();