-- Extend the existing append-only audit without rewriting published migration 019.
ALTER TABLE issue_events DROP CONSTRAINT issue_events_event_type_check;
ALTER TABLE issue_events ADD CONSTRAINT issue_events_event_type_check CHECK (event_type IN (
  'CREATED', 'STATUS_CHANGED', 'ASSIGNED', 'DUE_DATE_CHANGED',
  'ACTION_TAKEN', 'PROPOSED_SOLUTION', 'CAUSE_CONFIRMED', 'COMMENT_ADDED'
));

CREATE OR REPLACE FUNCTION require_issue_event_for_version() RETURNS trigger AS $$
DECLARE expected_event_type text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    expected_event_type := 'CREATED';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    expected_event_type := 'STATUS_CHANGED';
  ELSIF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
    expected_event_type := 'ASSIGNED';
  ELSIF NEW.due_at IS DISTINCT FROM OLD.due_at THEN
    expected_event_type := 'DUE_DATE_CHANGED';
  ELSE
    expected_event_type := NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM issue_events event
     WHERE event.issue_id = NEW.id AND event.workspace_id = NEW.workspace_id
       AND event.promotion_id = NEW.promotion_id AND event.revision_id = NEW.revision_id
       AND event.store_id = NEW.store_id AND event.observation_id = NEW.observation_id
       AND event.version = NEW.version
       AND (TG_OP = 'INSERT' AND event.visibility = 'CLIENT' OR
            TG_OP = 'UPDATE' AND NEW.client_version = OLD.client_version +
              CASE WHEN event.visibility = 'CLIENT' THEN 1 ELSE 0 END)
       AND (event.event_type = expected_event_type OR
            (TG_OP = 'UPDATE' AND expected_event_type IS NULL
             AND event.event_type IN ('ACTION_TAKEN', 'PROPOSED_SOLUTION', 'CAUSE_CONFIRMED', 'COMMENT_ADDED')))
  ) THEN RAISE EXCEPTION 'issue mutation requires a matching audit event'; END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
