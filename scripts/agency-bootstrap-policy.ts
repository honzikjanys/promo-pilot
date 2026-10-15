import { Client } from "pg";
import type { Database } from "../src/lib/db-types";

const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
const bootstrapFailureMessage = "Bootstrap správce agentury selhal; ověř lokální konfiguraci a existující účet.";

export function resolveAgencyBootstrapConfig(environment: NodeJS.ProcessEnv): {
  databaseUrl: string;
  email: string;
} {
  if (environment.NODE_ENV === "production") {
    throw new Error("Bootstrap správce agentury je zakázán v produkčním prostředí.");
  }
  const databaseUrl = environment.DATABASE_URL;
  const email = environment.AGENCY_ADMIN_EMAIL?.trim().toLowerCase();
  if (!databaseUrl || !email) {
    throw new Error("Bootstrap vyžaduje DATABASE_URL a explicitní AGENCY_ADMIN_EMAIL.");
  }

  let effectiveHost: string;
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error();
    effectiveHost = new Client({ connectionString: databaseUrl }).host.toLowerCase();
  } catch {
    throw new Error("Bootstrap vyžaduje platnou lokální PostgreSQL DATABASE_URL.");
  }
  if (!localHosts.has(effectiveHost)) {
    throw new Error("Bootstrap správce agentury lze spustit pouze proti lokální PostgreSQL databázi.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Bootstrap vyžaduje platný e-mail existujícího uživatele.");
  }
  return { databaseUrl, email };
}

export async function bootstrapFirstAgencyAdmin(database: Database, email: string): Promise<void> {
  const connection = await database.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT pg_advisory_xact_lock(732145901, 10)");
    const existingAdmin = await connection.query(
      "SELECT user_id FROM agency_memberships WHERE role = 'agency_admin' LIMIT 1",
    );
    if (existingAdmin.rows.length) throw new Error();
    const user = await connection.query<{ id: string }>(
      "SELECT id FROM users WHERE lower(email) = $1 FOR UPDATE",
      [email.trim().toLowerCase()],
    );
    if (user.rows.length !== 1 || !user.rows[0]) throw new Error();
    await connection.query(
      "INSERT INTO agency_memberships (user_id, role) VALUES ($1, 'agency_admin')",
      [user.rows[0].id],
    );
    await connection.query("COMMIT");
  } catch {
    await connection.query("ROLLBACK").catch(() => undefined);
    throw new Error(bootstrapFailureMessage);
  } finally {
    connection.release();
  }
}