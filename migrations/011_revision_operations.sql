ALTER TABLE promotion_revisions
  ADD COLUMN revision_operation text,
  ADD COLUMN change_reason text;

DROP TRIGGER promotion_revisions_immutable ON promotion_revisions;
DROP TRIGGER promotion_revisions_sealed_before_commit ON promotion_revisions;

UPDATE promotion_revisions
   SET revision_operation = CASE WHEN revision_no = 1 THEN 'CREATE' ELSE 'CHANGE' END;

ALTER TABLE promotion_revisions
  ALTER COLUMN revision_operation SET NOT NULL,
  ADD CONSTRAINT promotion_revisions_operation_check
    CHECK (revision_operation IN ('CREATE', 'CHANGE', 'CANCEL')),
  ADD CONSTRAINT promotion_revisions_cancel_reason_check
    CHECK (revision_operation <> 'CANCEL' OR (
      length(trim(coalesce(change_reason, ''))) BETWEEN 10 AND 6000
    ));

CREATE OR REPLACE FUNCTION guard_promotion_revision_mutation() RETURNS trigger AS $$
DECLARE
  effective_revision promotion_revisions%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'promotion revisions are immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.store_snapshot_sealed AND NEW.panel_revision_id IS NOT NULL THEN
      RAISE EXCEPTION 'panel-backed promotion revisions must be sealed after insertion';
    END IF;
    IF NEW.revision_no = 1 AND NEW.revision_operation <> 'CREATE' THEN
      RAISE EXCEPTION 'initial promotion revision must be CREATE';
    END IF;
    IF NEW.revision_no > 1 AND NEW.revision_operation = 'CREATE' THEN
      RAISE EXCEPTION 'CREATE is only valid for the initial promotion revision';
    END IF;
    IF NEW.revision_operation = 'CREATE' AND NEW.change_reason IS NOT NULL THEN
      RAISE EXCEPTION 'CREATE revisions must not carry a change reason';
    END IF;
    IF NEW.revision_operation IN ('CHANGE', 'CANCEL')
       AND length(trim(coalesce(NEW.change_reason, ''))) NOT BETWEEN 10 AND 6000 THEN
      RAISE EXCEPTION 'promotion changes require a meaningful bounded reason';
    END IF;
    IF NEW.revision_operation = 'CANCEL' THEN
      SELECT accepted_revision.* INTO effective_revision
        FROM promotions promotion
        JOIN promotion_revisions accepted_revision
          ON accepted_revision.id = promotion.accepted_revision_id
         AND accepted_revision.promotion_id = promotion.id
         AND accepted_revision.workspace_id = promotion.workspace_id
       WHERE promotion.id = NEW.promotion_id
         AND promotion.workspace_id = NEW.workspace_id
         AND promotion.accepted_revision_id IS NOT NULL
       FOR SHARE OF promotion;
      IF NOT FOUND OR effective_revision.revision_operation = 'CANCEL'
         OR NEW.snapshot IS DISTINCT FROM effective_revision.snapshot
         OR NEW.content_hash IS DISTINCT FROM effective_revision.content_hash
         OR ROW(NEW.title, NEW.product_name, NEW.promotion_type, NEW.start_date, NEW.end_date,
                NEW.panel_id, NEW.panel_revision_id, NEW.questionnaire_mode,
                NEW.questionnaire_template_id, NEW.questionnaire_template_version_id,
                NEW.questionnaire_snapshot, NEW.questionnaire_schema_version,
                NEW.questionnaire_content_hash)
            IS DISTINCT FROM
            ROW(effective_revision.title, effective_revision.product_name,
                effective_revision.promotion_type, effective_revision.start_date,
                effective_revision.end_date, effective_revision.panel_id,
                effective_revision.panel_revision_id, effective_revision.questionnaire_mode,
                effective_revision.questionnaire_template_id,
                effective_revision.questionnaire_template_version_id,
                effective_revision.questionnaire_snapshot,
                effective_revision.questionnaire_schema_version,
                effective_revision.questionnaire_content_hash) THEN
        RAISE EXCEPTION 'CANCEL must snapshot the exact effective accepted revision';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.store_snapshot_sealed IS FALSE
     AND NEW.store_snapshot_sealed IS TRUE
     AND ROW(NEW.id, NEW.promotion_id, NEW.workspace_id, NEW.revision_no, NEW.schema_version,
             NEW.title, NEW.product_name, NEW.promotion_type, NEW.start_date, NEW.end_date,
             NEW.snapshot, NEW.content_hash, NEW.workflow_state, NEW.created_by, NEW.created_at,
             NEW.panel_id, NEW.panel_revision_id, NEW.questionnaire_mode,
             NEW.questionnaire_template_id, NEW.questionnaire_template_version_id,
             NEW.questionnaire_snapshot, NEW.questionnaire_schema_version,
             NEW.questionnaire_content_hash, NEW.revision_operation, NEW.change_reason)
         IS NOT DISTINCT FROM
         ROW(OLD.id, OLD.promotion_id, OLD.workspace_id, OLD.revision_no, OLD.schema_version,
             OLD.title, OLD.product_name, OLD.promotion_type, OLD.start_date, OLD.end_date,
             OLD.snapshot, OLD.content_hash, OLD.workflow_state, OLD.created_by, OLD.created_at,
             OLD.panel_id, OLD.panel_revision_id, OLD.questionnaire_mode,
             OLD.questionnaire_template_id, OLD.questionnaire_template_version_id,
             OLD.questionnaire_snapshot, OLD.questionnaire_schema_version,
             OLD.questionnaire_content_hash, OLD.revision_operation, OLD.change_reason) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'promotion revisions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION require_sealed_promotion_revision() RETURNS trigger AS $$
DECLARE
  revision_row record;
  panel_revision_row record;
  questionnaire_row record;
  accepted_revision_row record;
BEGIN
  SELECT id, workspace_id, promotion_id, panel_id, panel_revision_id, revision_no,
         revision_operation, store_snapshot_sealed,
         questionnaire_mode, questionnaire_template_id, questionnaire_template_version_id,
         questionnaire_snapshot, questionnaire_schema_version, questionnaire_content_hash
    INTO revision_row
    FROM promotion_revisions
   WHERE id = NEW.id;
  IF NOT FOUND OR NOT revision_row.store_snapshot_sealed THEN
    RAISE EXCEPTION 'promotion revision store snapshots must be sealed before commit';
  END IF;

  IF revision_row.questionnaire_mode IN ('UNCONFIGURED', 'NONE') THEN
    IF revision_row.questionnaire_template_id IS NOT NULL
       OR revision_row.questionnaire_template_version_id IS NOT NULL
       OR revision_row.questionnaire_snapshot IS NOT NULL
       OR revision_row.questionnaire_schema_version IS NOT NULL
       OR revision_row.questionnaire_content_hash IS NOT NULL THEN
      RAISE EXCEPTION 'questionnaire-free promotion revision must not contain questionnaire data';
    END IF;
  ELSE
    SELECT t.scope, t.workspace_id, v.status, v.schema_version, v.definition, v.content_hash
      INTO questionnaire_row
      FROM questionnaire_template_versions v
      JOIN questionnaire_templates t ON t.id = v.template_id
     WHERE v.id = revision_row.questionnaire_template_version_id
       AND v.template_id = revision_row.questionnaire_template_id;
    IF NOT FOUND OR questionnaire_row.status <> 'PUBLISHED' THEN
      RAISE EXCEPTION 'promotion questionnaire must reference a published version';
    END IF;
    IF NOT (questionnaire_row.scope = 'AGENCY'
         OR (questionnaire_row.scope = 'WORKSPACE'
             AND questionnaire_row.workspace_id = revision_row.workspace_id)) THEN
      RAISE EXCEPTION 'promotion questionnaire template is outside workspace';
    END IF;
    IF revision_row.questionnaire_snapshot IS DISTINCT FROM questionnaire_row.definition
       OR revision_row.questionnaire_schema_version IS DISTINCT FROM questionnaire_row.schema_version
       OR revision_row.questionnaire_content_hash IS DISTINCT FROM questionnaire_row.content_hash THEN
      RAISE EXCEPTION 'promotion questionnaire snapshot differs from its published version';
    END IF;
  END IF;

  IF revision_row.revision_operation = 'CANCEL' THEN
    SELECT accepted_revision.id
      INTO accepted_revision_row
      FROM promotions promotion
      JOIN promotion_revisions accepted_revision
        ON accepted_revision.id = promotion.accepted_revision_id
       AND accepted_revision.promotion_id = promotion.id
       AND accepted_revision.workspace_id = promotion.workspace_id
     WHERE promotion.id = NEW.promotion_id
       AND promotion.workspace_id = revision_row.workspace_id
       AND accepted_revision.revision_operation <> 'CANCEL';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'CANCEL must have a non-cancel effective accepted revision';
    END IF;

    IF EXISTS (
      SELECT workspace_id, promotion_id, source_panel_id, source_panel_revision_id,
             store_id, store_code, chain_id, chain_code, name, street, city,
             is_active, is_serviceable
        FROM promotion_revision_stores
       WHERE promotion_revision_id = revision_row.id
      EXCEPT
      SELECT workspace_id, promotion_id, source_panel_id, source_panel_revision_id,
             store_id, store_code, chain_id, chain_code, name, street, city,
             is_active, is_serviceable
        FROM promotion_revision_stores
       WHERE promotion_revision_id = accepted_revision_row.id
    ) OR EXISTS (
      SELECT workspace_id, promotion_id, source_panel_id, source_panel_revision_id,
             store_id, store_code, chain_id, chain_code, name, street, city,
             is_active, is_serviceable
        FROM promotion_revision_stores
       WHERE promotion_revision_id = accepted_revision_row.id
      EXCEPT
      SELECT workspace_id, promotion_id, source_panel_id, source_panel_revision_id,
             store_id, store_code, chain_id, chain_code, name, street, city,
             is_active, is_serviceable
        FROM promotion_revision_stores
       WHERE promotion_revision_id = revision_row.id
    ) THEN
      RAISE EXCEPTION 'CANCEL store snapshot must exactly match the effective accepted revision';
    END IF;
    RETURN NULL;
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
       AND NOT EXISTS (
         SELECT 1
           FROM promotion_revision_stores previous_snapshot
           JOIN promotion_revisions previous_revision
             ON previous_revision.id = previous_snapshot.promotion_revision_id
          WHERE previous_revision.promotion_id = NEW.promotion_id
            AND previous_revision.workspace_id = revision_row.workspace_id
            AND previous_revision.revision_no = revision_row.revision_no - 1
            AND previous_revision.panel_revision_id = revision_row.panel_revision_id
            AND previous_snapshot.promotion_revision_id = previous_revision.id
            AND previous_snapshot.workspace_id = snapshot.workspace_id
            AND previous_snapshot.promotion_id = snapshot.promotion_id
            AND previous_snapshot.source_panel_id = snapshot.source_panel_id
            AND previous_snapshot.source_panel_revision_id = snapshot.source_panel_revision_id
            AND previous_snapshot.store_id = snapshot.store_id
            AND previous_snapshot.store_code = snapshot.store_code
            AND previous_snapshot.chain_id = snapshot.chain_id
            AND previous_snapshot.chain_code = snapshot.chain_code
            AND previous_snapshot.name = snapshot.name
            AND previous_snapshot.street IS NOT DISTINCT FROM snapshot.street
            AND previous_snapshot.city IS NOT DISTINCT FROM snapshot.city
            AND previous_snapshot.is_active = snapshot.is_active
            AND previous_snapshot.is_serviceable = snapshot.is_serviceable
       )
  ) THEN
    RAISE EXCEPTION 'promotion revision store snapshot is_active differs from the current store state';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER promotion_revisions_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON promotion_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_promotion_revision_mutation();

CREATE CONSTRAINT TRIGGER promotion_revisions_sealed_before_commit
  AFTER INSERT OR UPDATE ON promotion_revisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_sealed_promotion_revision();