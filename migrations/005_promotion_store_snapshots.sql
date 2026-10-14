ALTER TABLE store_panel_revision_stores
  ADD CONSTRAINT store_panel_revision_stores_snapshot_key
  UNIQUE (panel_revision_id, panel_id, workspace_id, store_id);

ALTER TABLE promotion_revisions
  ADD COLUMN panel_id uuid,
  ADD COLUMN panel_revision_id uuid,
  ADD COLUMN store_snapshot_sealed boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT promotion_revisions_panel_pair_check
    CHECK ((panel_id IS NULL) = (panel_revision_id IS NULL)),
  ADD CONSTRAINT promotion_revisions_panel_fk
    FOREIGN KEY (panel_id, workspace_id)
    REFERENCES store_panels(id, workspace_id) ON DELETE RESTRICT,
  ADD CONSTRAINT promotion_revisions_panel_revision_fk
    FOREIGN KEY (panel_revision_id, panel_id, workspace_id)
    REFERENCES store_panel_revisions(id, panel_id, workspace_id) ON DELETE RESTRICT;

CREATE TABLE promotion_revision_stores (
  workspace_id uuid NOT NULL,
  promotion_id uuid NOT NULL,
  promotion_revision_id uuid NOT NULL,
  source_panel_id uuid NOT NULL,
  source_panel_revision_id uuid NOT NULL,
  store_id uuid NOT NULL,
  store_code text NOT NULL,
  chain_id uuid NOT NULL,
  chain_code text NOT NULL,
  name text NOT NULL,
  street text,
  city text,
  is_active boolean NOT NULL,
  is_serviceable boolean NOT NULL,
  PRIMARY KEY (promotion_revision_id, store_id),
  FOREIGN KEY (promotion_revision_id, promotion_id, workspace_id)
    REFERENCES promotion_revisions(id, promotion_id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (store_id, workspace_id)
    REFERENCES stores(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (source_panel_revision_id, source_panel_id, workspace_id, store_id)
    REFERENCES store_panel_revision_stores(panel_revision_id, panel_id, workspace_id, store_id)
    ON DELETE RESTRICT
);

CREATE INDEX promotion_revision_stores_workspace_idx
  ON promotion_revision_stores(workspace_id, promotion_revision_id);

CREATE OR REPLACE FUNCTION guard_promotion_revision_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'promotion revisions are immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.store_snapshot_sealed AND NEW.panel_revision_id IS NOT NULL THEN
      RAISE EXCEPTION 'panel-backed promotion revisions must be sealed after insertion';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.store_snapshot_sealed IS FALSE
     AND NEW.store_snapshot_sealed IS TRUE
     AND ROW(NEW.id, NEW.promotion_id, NEW.workspace_id, NEW.revision_no, NEW.schema_version,
             NEW.title, NEW.product_name, NEW.promotion_type, NEW.start_date, NEW.end_date,
             NEW.snapshot, NEW.content_hash, NEW.workflow_state, NEW.created_by, NEW.created_at,
             NEW.panel_id, NEW.panel_revision_id)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.promotion_id, OLD.workspace_id, OLD.revision_no, OLD.schema_version,
             OLD.title, OLD.product_name, OLD.promotion_type, OLD.start_date, OLD.end_date,
             OLD.snapshot, OLD.content_hash, OLD.workflow_state, OLD.created_by, OLD.created_at,
             OLD.panel_id, OLD.panel_revision_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'promotion revisions are immutable';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER promotion_revisions_immutable ON promotion_revisions;
CREATE TRIGGER promotion_revisions_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON promotion_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_promotion_revision_mutation();

CREATE FUNCTION guard_promotion_revision_store_mutation() RETURNS trigger AS $$
DECLARE
  revision_sealed boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'promotion revision store snapshots are immutable';
  END IF;
  SELECT store_snapshot_sealed INTO revision_sealed
    FROM promotion_revisions
   WHERE id = NEW.promotion_revision_id
   FOR UPDATE;
  IF NOT FOUND OR revision_sealed THEN
    RAISE EXCEPTION 'promotion revision stores can only be inserted before sealing';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER promotion_revision_stores_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON promotion_revision_stores
  FOR EACH ROW EXECUTE FUNCTION guard_promotion_revision_store_mutation();

CREATE FUNCTION require_sealed_promotion_revision() RETURNS trigger AS $$
DECLARE
  revision_row record;
  panel_revision_row record;
BEGIN
  SELECT id, workspace_id, panel_id, panel_revision_id, store_snapshot_sealed
    INTO revision_row
    FROM promotion_revisions
   WHERE id = NEW.id;
  IF NOT FOUND OR NOT revision_row.store_snapshot_sealed THEN
    RAISE EXCEPTION 'promotion revision store snapshots must be sealed before commit';
  END IF;

  IF revision_row.panel_revision_id IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM promotion_revision_stores
       WHERE promotion_revision_id = revision_row.id
    ) THEN
      RAISE EXCEPTION 'promotion without a panel must have an empty store snapshot';
    END IF;
    RETURN NULL;
  END IF;

  SELECT id, panel_id, workspace_id, sealed_at
    INTO panel_revision_row
    FROM store_panel_revisions
   WHERE id = revision_row.panel_revision_id;
  IF NOT FOUND OR panel_revision_row.panel_id IS DISTINCT FROM revision_row.panel_id
     OR panel_revision_row.workspace_id IS DISTINCT FROM revision_row.workspace_id
     OR panel_revision_row.sealed_at IS NULL THEN
    RAISE EXCEPTION 'promotion source panel revision must be sealed in the same workspace';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM store_panel_revision_stores source
     WHERE source.panel_revision_id = revision_row.panel_revision_id
       AND NOT EXISTS (
         SELECT 1
           FROM promotion_revision_stores snapshot
          WHERE snapshot.promotion_revision_id = revision_row.id
            AND snapshot.workspace_id = revision_row.workspace_id
            AND snapshot.promotion_id = NEW.promotion_id
            AND snapshot.source_panel_id = revision_row.panel_id
            AND snapshot.source_panel_revision_id = revision_row.panel_revision_id
            AND snapshot.store_id = source.store_id
            AND snapshot.store_code = source.store_code
            AND snapshot.chain_id = source.chain_id
            AND snapshot.chain_code = source.chain_code
            AND snapshot.name = source.store_name
            AND snapshot.street IS NOT DISTINCT FROM source.street
            AND snapshot.city IS NOT DISTINCT FROM source.city
            AND snapshot.is_serviceable = source.is_serviceable
       )
  ) THEN
    RAISE EXCEPTION 'promotion revision store snapshot is missing or differs from panel membership';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM promotion_revision_stores snapshot
     WHERE snapshot.promotion_revision_id = revision_row.id
       AND NOT EXISTS (
         SELECT 1
           FROM store_panel_revision_stores source
          WHERE source.panel_revision_id = revision_row.panel_revision_id
            AND source.panel_id = snapshot.source_panel_id
            AND source.workspace_id = snapshot.workspace_id
            AND source.store_id = snapshot.store_id
       )
  ) THEN
    RAISE EXCEPTION 'promotion revision store snapshot contains a non-member store';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM promotion_revision_stores snapshot
      JOIN stores store
        ON store.id = snapshot.store_id
       AND store.workspace_id = snapshot.workspace_id
     WHERE snapshot.promotion_revision_id = revision_row.id
       AND snapshot.is_active IS DISTINCT FROM store.is_active
  ) THEN
    RAISE EXCEPTION 'promotion revision store snapshot is_active differs from the current store state';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER promotion_revisions_sealed_before_commit
  AFTER INSERT OR UPDATE ON promotion_revisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_sealed_promotion_revision();