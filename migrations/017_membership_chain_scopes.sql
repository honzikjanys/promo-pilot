ALTER TABLE memberships
  ADD COLUMN scope_mode text NOT NULL DEFAULT 'WORKSPACE'
    CHECK (scope_mode IN ('WORKSPACE', 'CHAINS'));

ALTER TABLE memberships
  ALTER COLUMN scope_mode SET DEFAULT 'CHAINS';

CREATE TABLE membership_chain_scopes (
  membership_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  chain_id uuid NOT NULL,
  PRIMARY KEY (membership_id, chain_id),
  FOREIGN KEY (membership_id, workspace_id)
    REFERENCES memberships(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX membership_chain_scopes_workspace_idx
  ON membership_chain_scopes(workspace_id, chain_id, membership_id);

CREATE TABLE membership_scope_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES users(id),
  previous_scope jsonb NOT NULL,
  new_scope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(previous_scope) = 'object'),
  CHECK (jsonb_typeof(new_scope) = 'object')
);

CREATE FUNCTION reject_membership_scope_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'membership scope audit is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER membership_scope_audit_immutable
  BEFORE UPDATE OR DELETE ON membership_scope_audit
  FOR EACH ROW EXECUTE FUNCTION reject_membership_scope_audit_mutation();
