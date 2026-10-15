import { Pool } from "pg";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "../src/lib/db-types";
import { bootstrapFirstAgencyAdmin, resolveAgencyBootstrapConfig } from "./agency-bootstrap-policy";

function parseArguments(arguments_: string[]): boolean {
  if (arguments_.length !== 2 || arguments_[0] !== "--email" || !arguments_[1]?.trim()) return false;
  process.env.AGENCY_ADMIN_EMAIL = arguments_[1];
  return true;
}

export async function runAgencyAdminBootstrap(
  environment: NodeJS.ProcessEnv,
  createPool: (databaseUrl: string) => Pool = (databaseUrl) => new Pool({ connectionString: databaseUrl }),
): Promise<boolean> {
  let pool: Pool | undefined;
  try {
    const { databaseUrl, email } = resolveAgencyBootstrapConfig(environment);
    pool = createPool(databaseUrl);
    await bootstrapFirstAgencyAdmin(pool as unknown as Database, email);
    console.log("První správce agentury byl nastaven pro existující účet.");
    return true;
  } catch {
    console.error("Bootstrap správce agentury selhal; ověř lokální konfiguraci a existující účet.");
    process.exitCode = 1;
    return false;
  } finally {
    if (pool) await pool.end().catch(() => { process.exitCode = 1; });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!parseArguments(process.argv.slice(2))) {
    console.error("Použití: npm run db:bootstrap-agency-admin -- --email existujici@uzivatel.cz");
    process.exitCode = 1;
  } else {
    await runAgencyAdminBootstrap(process.env);
  }
}