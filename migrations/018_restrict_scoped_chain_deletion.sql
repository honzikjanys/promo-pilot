ALTER TABLE membership_chain_scopes
  DROP CONSTRAINT membership_chain_scopes_chain_id_workspace_id_fkey,
  ADD CONSTRAINT membership_chain_scopes_chain_id_workspace_id_fkey
    FOREIGN KEY (chain_id, workspace_id)
    REFERENCES chains(id, workspace_id) ON DELETE RESTRICT;
