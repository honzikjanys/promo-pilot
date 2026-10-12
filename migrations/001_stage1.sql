CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE client_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  timezone text NOT NULL DEFAULT 'Europe/Prague',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('client_admin', 'requester', 'reader')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id),
  UNIQUE (id, workspace_id)
);

CREATE INDEX memberships_user_workspace_idx ON memberships(user_id, workspace_id);

CREATE TABLE promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id),
  promotion_code text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  current_revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, promotion_code),
  UNIQUE (id, workspace_id)
);

CREATE TABLE promotion_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  title text NOT NULL,
  product_name text NOT NULL,
  promotion_type text NOT NULL CHECK (promotion_type IN ('CDU', 'Letakova akce', 'Ukol', 'Info o letaku', 'Ticha promocni akce')),
  start_date date NOT NULL,
  end_date date NOT NULL,
  snapshot jsonb NOT NULL,
  content_hash char(64) NOT NULL,
  workflow_state text NOT NULL DEFAULT 'DRAFT' CHECK (workflow_state = 'DRAFT'),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (start_date <= end_date),
  UNIQUE (promotion_id, revision_no),
  UNIQUE (id, promotion_id, workspace_id),
  FOREIGN KEY (promotion_id, workspace_id)
    REFERENCES promotions(id, workspace_id) ON DELETE CASCADE
);

ALTER TABLE promotions
  ADD CONSTRAINT promotions_current_revision_fk
  FOREIGN KEY (current_revision_id, id, workspace_id)
  REFERENCES promotion_revisions(id, promotion_id, workspace_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX promotions_workspace_created_idx ON promotions(workspace_id, created_at DESC);
CREATE INDEX promotion_revisions_workspace_idx ON promotion_revisions(workspace_id, created_at DESC);

CREATE FUNCTION reject_promotion_revision_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'promotion revisions are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER promotion_revisions_immutable
  BEFORE UPDATE OR DELETE ON promotion_revisions
  FOR EACH ROW EXECUTE FUNCTION reject_promotion_revision_mutation();