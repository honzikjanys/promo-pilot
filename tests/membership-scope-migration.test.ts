import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { applyMigrations, migrationNames } from "../scripts/migrate";
import type { Database, Queryable } from "@/lib/db-types";

describe("membership chain scope migration", () => {
  it("preserves existing workspace access and defaults new memberships to fail-closed chain scope", async () => {
    const engine = new PGlite();
    try {
      const queryable: Queryable = {
        query: async <Row>(text: string, values: readonly unknown[] = []) => {
          if (!values.length && text.split(";").filter((part) => part.trim()).length > 1) {
            await engine.exec(text);
            return { rows: [] as Row[] };
          }
          return { rows: (await engine.query<Row>(text, [...values])).rows };
        },
      };
      const db: Database = {
        ...queryable,
        connect: async () => ({ query: queryable.query, release: () => undefined }),
      };
      const directory = fileURLToPath(new URL("../migrations", import.meta.url));
      await applyMigrations(db, directory, migrationNames.filter((name) => name < "017"));
      const users = await engine.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name)
         VALUES ('legacy@example.test','synthetic','Legacy'),('new@example.test','synthetic','New')
         RETURNING id`,
      );
      const organization = (await engine.query<{ id: string }>(
        "INSERT INTO organizations (name) VALUES ('Synthetic') RETURNING id",
      )).rows[0];
      const workspace = (await engine.query<{ id: string }>(
        "INSERT INTO client_workspaces (organization_id,name,slug) VALUES ($1,'Synthetic','scope-migration') RETURNING id",
        [organization.id],
      )).rows[0];
      await engine.query(
        "INSERT INTO memberships (user_id,workspace_id,role) VALUES ($1,$3,'requester'),($2,$3,'reader')",
        [users.rows[0].id, users.rows[1].id, workspace.id],
      );

      await applyMigrations(db, directory, migrationNames.filter((name) => name >= "017" && name < "019"));
      const existing = await engine.query<{ scopeMode: string }>(
        "SELECT scope_mode AS \"scopeMode\" FROM memberships WHERE user_id = $1",
        [users.rows[0].id],
      );
      const created = await engine.query<{ scopeMode: string }>(
        "SELECT scope_mode AS \"scopeMode\" FROM memberships WHERE user_id = $1",
        [users.rows[1].id],
      );
      expect(existing.rows[0].scopeMode).toBe("WORKSPACE");
      expect(created.rows[0].scopeMode).toBe("WORKSPACE");

      const third = (await engine.query<{ id: string }>(
        "INSERT INTO users (email,password_hash,display_name) VALUES ('later@example.test','synthetic','Later') RETURNING id",
      )).rows[0];
      const newMembership = await engine.query<{ scopeMode: string }>(
        `INSERT INTO memberships (user_id,workspace_id,role) VALUES ($1,$2,'requester')
         RETURNING scope_mode AS "scopeMode"`,
        [third.id, workspace.id],
      );
      expect(newMembership.rows[0].scopeMode).toBe("CHAINS");

      const membership = (await engine.query<{ id: string }>(
        "SELECT id FROM memberships WHERE user_id = $1",
        [users.rows[0].id],
      )).rows[0];
      const chain = (await engine.query<{ id: string }>(
        "INSERT INTO chains (workspace_id,chain_code,name) VALUES ($1,'UNUSED','Unused') RETURNING id",
        [workspace.id],
      )).rows[0];
      await engine.query(
        "INSERT INTO membership_chain_scopes (membership_id,workspace_id,chain_id) VALUES ($1,$2,$3)",
        [membership.id, workspace.id, chain.id],
      );
      await expect(engine.query("DELETE FROM chains WHERE id = $1", [chain.id])).rejects.toThrow("membership_chain_scopes_chain_id_workspace_id_fkey");
    } finally {
      await engine.close();
    }
  });
});
