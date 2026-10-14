CREATE OR REPLACE FUNCTION require_sealed_promotion_revision() RETURNS trigger AS $$
DECLARE
  revision_row record;
  panel_revision_row record;
  questionnaire_row record;
BEGIN
  SELECT id, workspace_id, promotion_id, panel_id, panel_revision_id, revision_no, store_snapshot_sealed,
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