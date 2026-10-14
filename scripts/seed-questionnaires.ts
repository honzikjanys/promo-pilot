import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { Client, Pool } from "pg";
import type { PoolConfig } from "pg";
import type { Database, Queryable } from "@/lib/db-types";
import {
  questionnaireContentHash,
  type QuestionnaireDefinition,
} from "../src/lib/questionnaire-service";

const creator = "system:questionnaire-defaults-v1";

const ids = {
  cdu: "10000000-0000-4000-8000-000000000001",
  cduVersion: "10000000-0000-4000-8000-000000000002",
  cduPos: "10000000-0000-4000-8000-000000000003",
  cduPosVersion: "10000000-0000-4000-8000-000000000004",
  leaflet: "10000000-0000-4000-8000-000000000005",
  leafletVersion: "10000000-0000-4000-8000-000000000006",
  task: "10000000-0000-4000-8000-000000000007",
  taskVersion: "10000000-0000-4000-8000-000000000008",
} as const;

const question = (
  id: string,
  type: "yesNo" | "singleChoice" | "multiChoice" | "text" | "photo",
  label: string,
  required = false,
  condition?: QuestionnaireDefinition["questions"][number]["condition"],
  options?: { id: string; label: string }[],
) => ({ id, type, label, required, ...(condition ? { condition } : {}), ...(options ? { options } : {}) });

const definitions: Array<{
  key: string;
  name: string;
  id: string;
  versionId: string;
  status: "DRAFT" | "PUBLISHED";
  definition: QuestionnaireDefinition;
}> = [
  {
    key: "cdu",
    name: "CDU",
    id: ids.cdu,
    versionId: ids.cduVersion,
    status: "PUBLISHED",
    definition: {
      title: "Kontrola CDU",
      description: "Kontrola vystavení CDU a doplnění dle zadání.",
      questions: [
        question("20000000-0000-4000-8000-000000000001", "yesNo", "Je CDU vystaveno?", true),
        question("20000000-0000-4000-8000-000000000002", "singleChoice", "Umístění CDU", false,
          { op: "equals", questionId: "20000000-0000-4000-8000-000000000001", value: true }, [
            { id: "30000000-0000-4000-8000-000000000001", label: "Dle zadání" },
            { id: "30000000-0000-4000-8000-000000000002", label: "Jiné místo" },
          ]),
        question("20000000-0000-4000-8000-000000000003", "multiChoice", "Důvod nevystavení", true,
          { op: "equals", questionId: "20000000-0000-4000-8000-000000000001", value: false }, [
            { id: "30000000-0000-4000-8000-000000000003", label: "Nedostatek zboží" },
            { id: "30000000-0000-4000-8000-000000000004", label: "Nedostatek místa" },
            { id: "30000000-0000-4000-8000-000000000005", label: "Materiál nedoručen" },
            { id: "30000000-0000-4000-8000-000000000006", label: "Jiný důvod" },
          ]),
        question("20000000-0000-4000-8000-000000000004", "text", "Náhradní vystavení / místo", false,
          { op: "equals", questionId: "20000000-0000-4000-8000-000000000001", value: false }),
        question("20000000-0000-4000-8000-000000000005", "yesNo", "Bylo doplněno dle zadání?", true,
          { op: "equals", questionId: "20000000-0000-4000-8000-000000000001", value: true }),
        question("20000000-0000-4000-8000-000000000006", "text", "Důvod nedoplnění", false,
          { op: "equals", questionId: "20000000-0000-4000-8000-000000000005", value: false }),
        question("20000000-0000-4000-8000-000000000007", "text", "Komentář"),
        question("20000000-0000-4000-8000-000000000008", "photo", "Foto vystavení"),
      ],
    },
  },
  {
    key: "cdu-pos",
    name: "CDU s POS",
    id: ids.cduPos,
    versionId: ids.cduPosVersion,
    status: "PUBLISHED",
    definition: {
      title: "Kontrola CDU s POS",
      description: "Kontrola CDU včetně umístění POS materiálu.",
      questions: [
        question("21000000-0000-4000-8000-000000000001", "yesNo", "Je CDU vystaveno?", true),
        question("21000000-0000-4000-8000-000000000002", "singleChoice", "Umístění CDU", true,
          { op: "equals", questionId: "21000000-0000-4000-8000-000000000001", value: true }, [
            { id: "31000000-0000-4000-8000-000000000001", label: "Dle zadání" },
            { id: "31000000-0000-4000-8000-000000000002", label: "Jiné místo" },
          ]),
        question("21000000-0000-4000-8000-000000000003", "multiChoice", "Důvod nesplnění CDU", true,
          { op: "equals", questionId: "21000000-0000-4000-8000-000000000001", value: false }, [
            { id: "31000000-0000-4000-8000-000000000003", label: "Nedostatek zboží" },
            { id: "31000000-0000-4000-8000-000000000004", label: "Materiál nedoručen" },
            { id: "31000000-0000-4000-8000-000000000005", label: "Nedostatek místa" },
          ]),
        question("21000000-0000-4000-8000-000000000004", "yesNo", "Je POS materiál umístěn?", true),
        question("21000000-0000-4000-8000-000000000005", "singleChoice", "Umístění POS materiálu", false,
          { op: "equals", questionId: "21000000-0000-4000-8000-000000000004", value: true }, [
            { id: "31000000-0000-4000-8000-000000000006", label: "U CDU" },
            { id: "31000000-0000-4000-8000-000000000007", label: "Jiné místo" },
          ]),
        question("21000000-0000-4000-8000-000000000006", "text", "Důvod chybějícího POS", false,
          { op: "equals", questionId: "21000000-0000-4000-8000-000000000004", value: false }),
        question("21000000-0000-4000-8000-000000000007", "yesNo", "Bylo doplněno dle zadání?", true),
        question("21000000-0000-4000-8000-000000000008", "text", "Komentář"),
        question("21000000-0000-4000-8000-000000000009", "photo", "Foto vystavení"),
      ],
    },
  },
  {
    key: "letakova-akce",
    name: "Letáková akce (pracovní návrh)",
    id: ids.leaflet,
    versionId: ids.leafletVersion,
    status: "DRAFT",
    definition: {
      title: "Kontrola letákové akce",
      description: "Pracovní návrh; metodiku kontrol je nutné potvrdit s agenturou před publikací.",
      metadata: { methodologyStatus: "needs_agency_confirmation", externallyValidated: false },
      questions: [
        question("22000000-0000-4000-8000-000000000001", "yesNo", "Je produkt dostupný?", true),
        question("22000000-0000-4000-8000-000000000002", "yesNo", "Je správná cenovka vystavena?", true),
        question("22000000-0000-4000-8000-000000000003", "yesNo", "Je na prodejně dostatečná zásoba?", true),
        question("22000000-0000-4000-8000-000000000004", "text", "Komentář k dostupnosti, ceně nebo zásobě"),
      ],
    },
  },
  {
    key: "ukol",
    name: "Úkol (pracovní návrh)",
    id: ids.task,
    versionId: ids.taskVersion,
    status: "DRAFT",
    definition: {
      title: "Kontrola instalace úkolu",
      description: "Startovní návrh pro instalaci palety, wobbleru nebo jiného POS prvku.",
      questions: [
        question("23000000-0000-4000-8000-000000000001", "yesNo", "Je úkol proveden podle zadání?", true),
        question("23000000-0000-4000-8000-000000000002", "singleChoice", "Typ nainstalovaného POS prvku", false,
          { op: "equals", questionId: "23000000-0000-4000-8000-000000000001", value: true }, [
            { id: "33000000-0000-4000-8000-000000000001", label: "Paleta" },
            { id: "33000000-0000-4000-8000-000000000002", label: "Wobbler" },
            { id: "33000000-0000-4000-8000-000000000003", label: "Jiné" },
          ]),
        question("23000000-0000-4000-8000-000000000003", "text", "Důvod nesplnění", false,
          { op: "equals", questionId: "23000000-0000-4000-8000-000000000001", value: false }),
        question("23000000-0000-4000-8000-000000000004", "text", "Komentář"),
        question("23000000-0000-4000-8000-000000000005", "photo", "Foto instalace"),
      ],
    },
  },
];

async function transaction<T>(db: Database, action: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function seedSharedQuestionnaires(db: Database): Promise<void> {
  await transaction(db, async (client) => {
    for (const template of definitions) {
      await client.query(
        `INSERT INTO questionnaire_templates (id, template_key, name, scope, created_by)
         VALUES ($1, $2, $3, 'AGENCY', $4)
         ON CONFLICT (template_key) WHERE scope = 'AGENCY' DO NOTHING`,
        [template.id, template.key, template.name, creator],
      );
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM questionnaire_templates WHERE scope = 'AGENCY' AND template_key = $1`,
        [template.key],
      );
      const templateId = existing.rows[0]?.id;
      if (!templateId) throw new Error(`Unable to resolve seeded questionnaire ${template.key}`);
      const contentHash = questionnaireContentHash(template.definition);
      await client.query(
        `INSERT INTO questionnaire_template_versions
           (id, template_id, version_no, status, schema_version, definition,
            content_hash, created_by, published_at)
         VALUES ($1, $2, 1, 'DRAFT', 1, $3::jsonb, $4, $5, NULL)
         ON CONFLICT (template_id, version_no) DO NOTHING`,
        [template.versionId, templateId, JSON.stringify(template.definition), contentHash, creator],
      );
      if (template.status === "PUBLISHED") {
        await client.query(
          `UPDATE questionnaire_template_versions
              SET status = 'PUBLISHED', published_at = now()
            WHERE id = $1 AND status = 'DRAFT'`,
          [template.versionId],
        );
      }
      const version = await client.query<{ id: string; status: string; contentHash: string }>(
        `SELECT id, status, content_hash AS "contentHash"
           FROM questionnaire_template_versions
          WHERE template_id = $1 AND version_no = 1`,
        [templateId],
      );
      if (!version.rows[0] || version.rows[0].contentHash.trim() !== contentHash
        || version.rows[0].status !== template.status) {
        throw new Error(`Seeded questionnaire ${template.key} differs from its declared default`);
      }
    }

    const sharedCdu = await client.query<{ id: string }>(
      `SELECT id FROM questionnaire_templates WHERE scope = 'AGENCY' AND template_key = 'cdu'`,
    );
    const cduVersion = await client.query<{ id: string }>(
      `SELECT id FROM questionnaire_template_versions WHERE template_id = $1 AND version_no = 1`,
      [sharedCdu.rows[0].id],
    );
    await client.query(
      `INSERT INTO questionnaire_type_mappings
         (workspace_id, promotion_type, mapping_mode, template_id, template_version_id, created_by)
       VALUES (NULL, 'CDU', 'TEMPLATE', $1, $2, $3)
       ON CONFLICT (promotion_type) WHERE workspace_id IS NULL DO NOTHING`,
      [sharedCdu.rows[0].id, cduVersion.rows[0].id, creator],
    );
    await client.query(
      `INSERT INTO questionnaire_type_mappings
         (workspace_id, promotion_type, mapping_mode, created_by)
       VALUES (NULL, 'Info o letaku', 'NONE', $1)
       ON CONFLICT (promotion_type) WHERE workspace_id IS NULL DO NOTHING`,
      [creator],
    );
  });
}

const localDatabaseUrlError = "Questionnaire seed requires a local PostgreSQL database URL.";
const productionDatabaseError = "Questionnaire seeding is disabled in production.";

export function resolveQuestionnaireSeedConfig(
  rawUrl: string | undefined,
  nodeEnv: string | undefined,
): PoolConfig {
  if (nodeEnv === "production") throw new Error(productionDatabaseError);
  if (!rawUrl) throw new Error(localDatabaseUrlError);

  try {
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:") {
      throw new Error();
    }
    const effectiveHost = new Client({ connectionString: rawUrl }).host;
    if (!["localhost", "127.0.0.1", "::1"].includes(effectiveHost)) throw new Error();
  } catch {
    throw new Error(localDatabaseUrlError);
  }

  return { connectionString: rawUrl };
}

async function main() {
  const config = resolveQuestionnaireSeedConfig(process.env.DATABASE_URL, process.env.NODE_ENV);
  const pool = new Pool(config);
  try {
    await seedSharedQuestionnaires(pool as unknown as Database);
    console.log("Sdílené výchozí dotazníky byly ověřeny a doplněny (bez přepsání existujících mapování).");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}