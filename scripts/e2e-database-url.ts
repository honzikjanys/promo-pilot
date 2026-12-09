export function assertE2EDatabaseUrl(databaseUrl: string): void {
  let parsedDatabaseUrl: URL;
  try {
    parsedDatabaseUrl = new URL(databaseUrl);
  } catch {
    throw new Error("PROMOPILOT_E2E_DATABASE_URL musí být platná lokální testovací URL.");
  }

  if (
    parsedDatabaseUrl.protocol !== "postgresql:"
    || parsedDatabaseUrl.hostname !== "127.0.0.1"
    || parsedDatabaseUrl.port !== "55555"
    || parsedDatabaseUrl.pathname !== "/promopilot"
    || parsedDatabaseUrl.username !== "promopilot"
    || !parsedDatabaseUrl.password
    || parsedDatabaseUrl.search
    || parsedDatabaseUrl.hash
  ) {
    throw new Error("DB-backed smoke dovoluje pouze promo-pilot-verification na 127.0.0.1:55555.");
  }
}
