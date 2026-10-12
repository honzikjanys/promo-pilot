import { Pool } from "pg";
import type { Database } from "@/lib/db-types";

const globalForDatabase = globalThis as typeof globalThis & {
  promotionPool?: Pool;
};

const pool = globalForDatabase.promotionPool ?? new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
});

if (process.env.NODE_ENV !== "production") {
  globalForDatabase.promotionPool = pool;
}

export const database = pool as unknown as Database;