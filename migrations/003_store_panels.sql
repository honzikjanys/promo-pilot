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

CREATE FUNCTION reject_store_panel_revision_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'store panel revisions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER store_panel_revisions_immutable
  BEFORE UPDATE OR DELETE ON store_panel_revisions
  FOR EACH ROW EXECUTE FUNCTION reject_store_panel_revision_mutation();

CREATE TRIGGER store_panel_revision_stores_immutable
  BEFORE UPDATE OR DELETE ON store_panel_revision_stores
  FOR EACH ROW EXECUTE FUNCTION reject_store_panel_revision_mutation();

CREATE FUNCTION guard_store_panel_current_revision() RETURNS trigger AS $$
DECLARE
  old_revision_no integer;
  new_revision_no integer;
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

  SELECT revision_no INTO new_revision_no
    FROM store_panel_revisions
   WHERE id = NEW.current_revision_id AND panel_id = NEW.id AND workspace_id = NEW.workspace_id;

  IF new_revision_no IS NULL OR new_revision_no <> old_revision_no + 1 THEN
    RAISE EXCEPTION 'store panel current revision must advance by one';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER store_panels_current_revision_guard
  BEFORE UPDATE OF current_revision_id, name ON store_panels
  FOR EACH ROW EXECUTE FUNCTION guard_store_panel_current_revision();