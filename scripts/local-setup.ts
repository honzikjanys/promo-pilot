import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { addMissingDemoSeedConfig } from "./seed-policy";

const postgresPort = "55432";
const databasePassword = randomBytes(24).toString("base64url");
const secret = randomBytes(32).toString("base64url");
const demoSeedPassword = randomBytes(24).toString("base64url");
const databaseUrl = new URL(`postgresql://promopilot@localhost:${postgresPort}/promopilot`);
databaseUrl.password = databasePassword;
const contents = [
  `DATABASE_URL=${databaseUrl.toString()}`,
  `POSTGRES_PORT=${postgresPort}`,
  `POSTGRES_PASSWORD=${databasePassword}`,
  `NEXTAUTH_SECRET=${secret}`,
  "DEMO_SEED_ENABLED=true",
  `DEMO_SEED_PASSWORD=${demoSeedPassword}`,
  "",
].join("\n");

try {
  await writeFile(".env", contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
  await chmod(".env", 0o600);
  console.log("Vytvořen .env s náhodnými lokálními tajnými hodnotami.");
} catch (error) {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
    if (process.argv.includes("--repair-database-port")) {
      const existing = await readFile(".env", "utf8");
      const urlLine = existing.split(/\r?\n/).find((line) => line.startsWith("DATABASE_URL="));
      if (!urlLine) throw new Error(".env neobsahuje DATABASE_URL; soubor nebyl změněn.");
      let currentUrl: URL;
      try {
        currentUrl = new URL(urlLine.slice("DATABASE_URL=".length));
      } catch {
        throw new Error("DATABASE_URL v .env není platná URL; soubor nebyl změněn. Opravte ji a spusťte opravu znovu.");
      }
      if (currentUrl.protocol !== "postgres:" && currentUrl.protocol !== "postgresql:") {
        throw new Error("DATABASE_URL v .env musí být PostgreSQL URL; soubor nebyl změněn.");
      }
      currentUrl.port = postgresPort;
      const withDemoSeedConfig = addMissingDemoSeedConfig(existing, demoSeedPassword);
      const retainedLines = withDemoSeedConfig
        .split(/\r?\n/)
        .filter((line) => !line.startsWith("DATABASE_URL=") && !line.startsWith("POSTGRES_PORT="));
      const repaired = [`DATABASE_URL=${currentUrl.toString()}`, `POSTGRES_PORT=${postgresPort}`, ...retainedLines].join("\n");
      await writeFile(".env", repaired, { encoding: "utf8", mode: 0o600 });
      await chmod(".env", 0o600);
      console.log("Lokální PostgreSQL port upraven na 55432; tajné hodnoty zachovány.");
    } else {
      console.error(".env již existuje; nebyl změněn.");
      process.exitCode = 1;
    }
  } else {
    throw error;
  }
}