import { Client } from "pg";

export const demoUserUpsertSql = `INSERT INTO users (email, password_hash, display_name)
  VALUES ($1, $2, $3)
  ON CONFLICT (email) DO UPDATE
    SET display_name = EXCLUDED.display_name
  RETURNING id`;

export function addMissingDemoSeedConfig(contents: string, generatedPassword: string): string {
  const additions: string[] = [];
  if (!/^\s*(?:export\s+)?DEMO_SEED_ENABLED\s*=/m.test(contents)) {
    additions.push("DEMO_SEED_ENABLED=true");
  }
  if (!/^\s*(?:export\s+)?DEMO_SEED_PASSWORD\s*=/m.test(contents)) {
    additions.push(`DEMO_SEED_PASSWORD=${generatedPassword}`);
  }
  if (additions.length === 0) return contents;

  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const separator = contents.length > 0 && !/\r?\n$/.test(contents) ? newline : "";
  return `${contents}${separator}${additions.join(newline)}${newline}`;
}

export function demoSeedCompletionMessage(emails: readonly string[]): string {
  return `Vytvořen syntetický seed dvou izolovaných klientských workspace. Demo účty: ${emails.join(", ")}. Heslo je v lokální konfiguraci.`;
}

export function resolveDemoSeedConfig(environment: NodeJS.ProcessEnv): {
  databaseUrl: string;
  demoPassword: string;
} {
  if (environment.NODE_ENV === "production") {
    throw new Error("Demo seed je zakázán v produkčním prostředí.");
  }
  if (environment.DEMO_SEED_ENABLED !== "true") {
    throw new Error("Demo seed vyžaduje DEMO_SEED_ENABLED=true.");
  }

  const databaseUrl = environment.DATABASE_URL;
  const demoPassword = environment.DEMO_SEED_PASSWORD;
  if (!databaseUrl || !demoPassword?.trim()) {
    throw new Error("Demo seed vyžaduje DATABASE_URL a neprázdné DEMO_SEED_PASSWORD.");
  }

  let databaseHost: string;
  try {
    const parsedUrl = new URL(databaseUrl);
    if (parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:") {
      throw new Error();
    }
    databaseHost = new Client({ connectionString: databaseUrl }).host.toLowerCase();
  } catch {
    throw new Error("Demo seed vyžaduje platnou lokální PostgreSQL DATABASE_URL.");
  }

  if (!["localhost", "127.0.0.1", "::1"].includes(databaseHost)) {
    throw new Error("Demo seed lze spustit pouze proti lokální PostgreSQL databázi.");
  }

  return { databaseUrl, demoPassword };
}