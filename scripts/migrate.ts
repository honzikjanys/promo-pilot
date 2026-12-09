import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { Database } from "@/lib/db-types";

export const migrationNames = [
  "001_stage1.sql",
  "002_store_reference_data.sql",
  "003_store_panels.sql",
  "004_store_panel_sealing_upgrade.sql",
  "005_promotion_store_snapshots.sql",
  "006_questionnaires.sql",
  "007_promotion_questionnaire_snapshots.sql",
  "008_preserve_promotion_store_snapshots.sql",
  "009_client_approval_workflow.sql",
  "010_agency_acceptance.sql",
  "011_revision_operations.sql",
  "012_versioned_exports.sql",
  "013_status_imports.sql",
  "014_status_observation_corrections.sql",
  "015_status_import_profiles.sql",
  "016_revision_attachments.sql",
  "017_membership_chain_scopes.sql",
  "018_restrict_scoped_chain_deletion.sql",
  "019_reason_catalog_and_issues.sql",
  "020_issue_comments.sql",
  "021_promotion_store_comments.sql",
];

export async function applyMigrations(
  database: Database,
  migrationsDirectory = resolve("migrations"),
  selectedMigrations: readonly string[] = migrationNames,
): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const migrationName of selectedMigrations) {
    const alreadyApplied = await database.query(
      "SELECT 1 FROM schema_migrations WHERE name = $1",
      [migrationName],
    );
    if (alreadyApplied.rows.length) {
      console.log(`${migrationName}: již aplikována`);
      continue;
    }

    const sql = await readFile(resolve(migrationsDirectory, migrationName), "utf8");
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [migrationName]);
      await client.query("COMMIT");
      console.log(`${migrationName}: aplikována`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await applyMigrations(pool as unknown as Database);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}