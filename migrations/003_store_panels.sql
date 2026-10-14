CREATE TABLE store_panels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  current_revision_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id)
);

CREATE UNIQUE INDEX store_panels_workspace_name_unique
  ON store_panels (workspace_id, lower(name));

CREATE TABLE store_panel_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  panel_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  panel_name text NOT NULL CHECK (length(btrim(panel_name)) > 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  sealed_at timestamptz,
  UNIQUE (panel_id, revision_no),
  UNIQUE (id, panel_id, workspace_id),
  FOREIGN KEY (panel_id, workspace_id)
    REFERENCES store_panels(id, workspace_id) ON DELETE CASCADE
);

ALTER TABLE store_panels
  ADD CONSTRAINT store_panels_current_revision_fk
  FOREIGN KEY (current_revision_id, id, workspace_id)
  REFERENCES store_panel_revisions(id, panel_id, workspace_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE store_panel_revision_stores (
  panel_revision_id uuid NOT NULL,
  panel_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  store_id uuid NOT NULL,
  chain_id uuid NOT NULL,
  store_code text NOT NULL,
  chain_code text NOT NULL,
  store_name text NOT NULL,
  street text,
  city text,
  is_serviceable boolean NOT NULL,
  PRIMARY KEY (panel_revision_id, store_id),
  FOREIGN KEY (panel_revision_id, panel_id, workspace_id)
    REFERENCES store_panel_revisions(id, panel_id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, workspace_id)
    REFERENCES stores(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE RESTRICT
);

CREATE INDEX store_panels_workspace_idx ON store_panels(workspace_id, created_at DESC);
CREATE INDEX store_panel_revisions_panel_idx
  ON store_panel_revisions(workspace_id, panel_id, revision_no DESC);

CREATE FUNCTION guard_store_panel_revision_mutation() RETURNS trigger AS $$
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

CREATE FUNCTION require_sealed_store_panel_revision() RETURNS trigger AS $$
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

CREATE FUNCTION guard_store_panel_revision_store_mutation() RETURNS trigger AS $$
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

CREATE FUNCTION guard_store_panel_current_revision() RETURNS trigger AS $$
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