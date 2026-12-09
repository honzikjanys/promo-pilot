-- Stable-object communication; revision/issue event history remains independent.
CREATE TABLE record_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id),
  promotion_id uuid,
  store_id uuid,
  actor_id uuid NOT NULL REFERENCES users(id),
  actor_kind text NOT NULL CHECK (actor_kind IN ('CLIENT', 'AGENCY')),
  visibility text NOT NULL CHECK (visibility IN ('CLIENT', 'AGENCY_INTERNAL')),
  body text NOT NULL CHECK (body = btrim(body) AND char_length(body) BETWEEN 10 AND 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (num_nonnulls(promotion_id, store_id) = 1),
  CHECK (actor_kind = 'AGENCY' OR visibility = 'CLIENT'),
  FOREIGN KEY (promotion_id, workspace_id) REFERENCES promotions(id, workspace_id),
  FOREIGN KEY (store_id, workspace_id) REFERENCES stores(id, workspace_id)
);

CREATE INDEX record_comments_promotion_idx
  ON record_comments(workspace_id, promotion_id, created_at, id) WHERE promotion_id IS NOT NULL;
CREATE INDEX record_comments_store_idx
  ON record_comments(workspace_id, store_id, created_at, id) WHERE store_id IS NOT NULL;

CREATE FUNCTION reject_record_comment_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'record comments are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER record_comments_append_only
  BEFORE UPDATE OR DELETE ON record_comments
  FOR EACH ROW EXECUTE FUNCTION reject_record_comment_mutation();

CREATE TRIGGER record_comments_no_truncate
  BEFORE TRUNCATE ON record_comments
  FOR EACH STATEMENT EXECUTE FUNCTION reject_record_comment_mutation();
