import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const migrationName = "001_stage1.sql";
  const alreadyApplied = await pool.query(
    "SELECT 1 FROM schema_migrations WHERE name = $1",
    [migrationName],
  );
  if (alreadyApplied.rowCount) {
    console.log(`${migrationName}: již aplikována`);
  } else {
    const sql = await readFile(resolve("migrations", migrationName), "utf8");
    const client = await pool.connect();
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
} finally {
  await pool.end();
}