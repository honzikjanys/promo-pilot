import { hash } from "bcryptjs";
import { Pool } from "pg";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database, TransactionClient } from "../src/lib/db-types";
import { resolveDemoSeedConfig } from "./seed-policy";

const demoIdentities = [
  { email: "kam@northstar.local", workspaceSlug: "demo-northstar" },
  { email: "kam@morning.local", workspaceSlug: "demo-morning" },
] as const;

const resetFailureMessage = "Synchronizace demo hesel selhala; ověř lokální konfiguraci a databázi.";
const resetSuccessMessage = "Hesla demo účtů byla synchronizována.";

type ResetPool = Database & { end(): Promise<void> };
type ResetPoolFactory = (databaseUrl: string) => ResetPool;

export async function resetDemoPasswords(database: Database, password: string): Promise<void> {
  let connection: TransactionClient | undefined;
  let transactionStarted = false;

  try {
    connection = await database.connect();
    await connection.query("BEGIN");
    transactionStarted = true;

    const expectedAccounts = await connection.query<{ email: string; slug: string }>(
      `SELECT u.email, w.slug
         FROM users u
         JOIN memberships m ON m.user_id = u.id
         JOIN client_workspaces w ON w.id = m.workspace_id
        WHERE (u.email = $1 AND w.slug = $2)
           OR (u.email = $3 AND w.slug = $4)
        FOR UPDATE OF u, m, w`,
      [demoIdentities[0].email, demoIdentities[0].workspaceSlug,
        demoIdentities[1].email, demoIdentities[1].workspaceSlug],
    );
    const foundAccounts = new Set(expectedAccounts.rows.map(({ email, slug }) => `${email}\0${slug}`));
    if (foundAccounts.size !== demoIdentities.length || demoIdentities.some(
      ({ email, workspaceSlug }) => !foundAccounts.has(`${email}\0${workspaceSlug}`),
    )) {
      throw new Error();
    }

    const passwordHash = await hash(password, 12);
    const updatedAccounts = await connection.query<{ email: string }>(
      `UPDATE users u
          SET password_hash = $1
        WHERE (u.email = $2 AND EXISTS (
                 SELECT 1 FROM memberships m
                 JOIN client_workspaces w ON w.id = m.workspace_id
                 WHERE m.user_id = u.id AND w.slug = $3
               ))
           OR (u.email = $4 AND EXISTS (
                 SELECT 1 FROM memberships m
                 JOIN client_workspaces w ON w.id = m.workspace_id
                 WHERE m.user_id = u.id AND w.slug = $5
               ))
        RETURNING u.email`,
      [passwordHash, demoIdentities[0].email, demoIdentities[0].workspaceSlug,
        demoIdentities[1].email, demoIdentities[1].workspaceSlug],
    );
    const updatedEmails = new Set(updatedAccounts.rows.map(({ email }) => email));
    if (updatedEmails.size !== demoIdentities.length || demoIdentities.some(
      ({ email }) => !updatedEmails.has(email),
    )) {
      throw new Error();
    }

    await connection.query("COMMIT");
    transactionStarted = false;
  } catch {
    if (connection && transactionStarted) {
      await connection.query("ROLLBACK").catch(() => undefined);
    }
    throw new Error(resetFailureMessage);
  } finally {
    connection?.release();
  }
}

export async function runDemoPasswordReset(
  environment: NodeJS.ProcessEnv,
  createPool: ResetPoolFactory = (databaseUrl) => new Pool({ connectionString: databaseUrl }),
): Promise<boolean> {
  let pool: ResetPool | undefined;
  try {
    const { databaseUrl, demoPassword } = resolveDemoSeedConfig(environment);
    pool = createPool(databaseUrl);
    await resetDemoPasswords(pool, demoPassword);
    console.log(resetSuccessMessage);
    return true;
  } catch {
    console.error(resetFailureMessage);
    process.exitCode = 1;
    return false;
  } finally {
    if (pool) {
      await pool.end().catch(() => {
        process.exitCode = 1;
      });
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runDemoPasswordReset(process.env);
}