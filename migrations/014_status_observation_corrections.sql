-- Corrections append a new observation, never mutate an earlier one.
-- Rollback requires restoring a pre-migration backup: dropping lineage would
-- lose audit information and the original uniqueness cannot hold afterwards.
DO $$
DECLARE constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'status_observations'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) IN (
        'UNIQUE (workspace_id, source_system, dedup_key)',
        'UNIQUE (workspace_id, source_system, source_record_id)'
      )
  LOOP
    EXECUTE format('ALTER TABLE status_observations DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE status_observations
  ADD COLUMN correction_of uuid,
  ADD COLUMN correction_reason text,
  ADD CONSTRAINT status_observation_correction_reason CHECK (
    (correction_of IS NULL AND correction_reason IS NULL) OR
    (correction_of IS NOT NULL AND source_record_id IS NOT NULL AND correction_reason IS NOT NULL
      AND correction_of <> id AND length(trim(correction_reason)) BETWEEN 10 AND 2000)
  ),
  ADD CONSTRAINT status_observation_lineage_identity UNIQUE
    (id, workspace_id, source_system, source_record_id, promotion_id, revision_id, store_id),
  ADD CONSTRAINT status_observation_predecessor_fk FOREIGN KEY
    (correction_of, workspace_id, source_system, source_record_id, promotion_id, revision_id, store_id)
    REFERENCES status_observations
    (id, workspace_id, source_system, source_record_id, promotion_id, revision_id, store_id) ON DELETE RESTRICT,
  ADD CONSTRAINT status_observation_single_successor UNIQUE (correction_of);

CREATE UNIQUE INDEX status_observation_root_dedup_idx
  ON status_observations(workspace_id, source_system, dedup_key) WHERE correction_of IS NULL;
CREATE UNIQUE INDEX status_observation_root_source_id_idx
  ON status_observations(workspace_id, source_system, source_record_id) WHERE correction_of IS NULL AND source_record_id IS NOT NULL;
