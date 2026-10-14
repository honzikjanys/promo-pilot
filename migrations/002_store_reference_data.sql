CREATE TABLE chains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  chain_code text NOT NULL CHECK (length(btrim(chain_code)) > 0),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, chain_code),
  UNIQUE (id, workspace_id)
);

CREATE TABLE stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
  chain_id uuid NOT NULL,
  store_code text NOT NULL CHECK (length(btrim(store_code)) > 0),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  street text,
  city text,
  is_active boolean NOT NULL DEFAULT true,
  is_serviceable boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, chain_id, store_code),
  UNIQUE (id, workspace_id),
  FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX stores_workspace_chain_idx ON stores(workspace_id, chain_id);