import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database, Queryable } from "@/lib/db-types";
import { applyMigrations } from "../scripts/migrate";
import {
  resolveQuestionnaireSeedConfig,
  seedSharedQuestionnaires,
} from "../scripts/seed-questionnaires";
import {
  createQuestionnaire,
  getQuestionnaireVersion,
  getEffectiveQuestionnaireMapping,
  listQuestionnaires,
  publishQuestionnaireVersion,
  questionnaireContentHash,
  questionnaireDefinitionSchema,
  QuestionnaireAccessError,
  QuestionnaireConflictError,
  QuestionnaireForbiddenError,
  QuestionnaireNotFoundError,
  setQuestionnaireMapping,
  updateQuestionnaireVersion,
} from "../src/lib/questionnaire-service";

const migrationDirectory = fileURLToPath(new URL("../migrations", import.meta.url));
const questionA = "40000000-0000-4000-8000-000000000001";
const questionB = "40000000-0000-4000-8000-000000000002";
const optionA = "50000000-0000-4000-8000-000000000001";
const optionB = "50000000-0000-4000-8000-000000000002";

const validDefinition = {
  title: "Kontrola",
  questions: [
    { id: questionA, type: "yesNo", label: "Provedeno?", required: true },
    { id: questionB, type: "text", label: "Komentář", required: false,
      condition: { op: "equals", questionId: questionA, value: false } },
  ],
};
const parsedValidDefinition = questionnaireDefinitionSchema.parse(validDefinition);
const localDatabaseUrlError = "Questionnaire seed requires a local PostgreSQL database URL.";
const productionDatabaseError = "Questionnaire seeding is disabled in production.";

function expectSafeConfigError(
  connectionString: string | undefined,
  nodeEnv: string | undefined,
  expectedMessage: string,
) {
  let caughtError: unknown;
  try {
    resolveQuestionnaireSeedConfig(connectionString, nodeEnv);
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(Error);
  if (!(caughtError instanceof Error)) throw new Error("Expected configuration resolution to fail.");
  expect(caughtError.message).toBe(expectedMessage);
  expect(caughtError.message).not.toContain("fake-user");
  expect(caughtError.message).not.toContain("fake-password");
  expect(caughtError.message).not.toContain("remote.example");
}

let engine: PGlite;
let db: Database;
let adminA: string;
let requesterA: string;
let readerA: string;
let adminB: string;
let workspaceA: string;
let workspaceB: string;

beforeEach(async () => {
  engine = new PGlite();
  const queryable: Queryable = {
    query: async <Row>(text: string, values: readonly unknown[] = []) => {
      if (values.length === 0 && text.split(";").filter((statement) => statement.trim()).length > 1) {
        await engine.exec(text);
        return { rows: [] as Row[] };
      }
      const result = await engine.query<Row>(text, [...values]);
      return { rows: result.rows };
    },
  };
  db = {
    ...queryable,
    connect: async () => ({ query: queryable.query.bind(queryable), release: () => undefined }),
  };
  await applyMigrations(db, migrationDirectory);
  const users = await engine.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ('questionnaire-admin-a@example.test', 'synthetic', 'Admin A'),
            ('questionnaire-requester-a@example.test', 'synthetic', 'Requester A'),
            ('questionnaire-reader-a@example.test', 'synthetic', 'Reader A'),
            ('questionnaire-admin-b@example.test', 'synthetic', 'Admin B') RETURNING id`,
  );
  [adminA, requesterA, readerA, adminB] = users.rows.map((user) => user.id);
  const organizations = await engine.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ('Questionnaire A'), ('Questionnaire B') RETURNING id",
  );
  const workspaces = await engine.query<{ id: string }>(
    `INSERT INTO client_workspaces (organization_id, name, slug)
     VALUES ($1, 'Workspace A', 'questionnaire-a'), ($2, 'Workspace B', 'questionnaire-b') RETURNING id`,
    organizations.rows.map((organization) => organization.id),
  );
  [workspaceA, workspaceB] = workspaces.rows.map((workspace) => workspace.id);
  await engine.query(
    `INSERT INTO memberships (user_id, workspace_id, role)
     VALUES ($1, $2, 'client_admin'), ($3, $2, 'requester'), ($4, $2, 'reader'), ($5, $6, 'client_admin')`,
    [adminA, workspaceA, requesterA, readerA, adminB, workspaceB],
  );
});

afterEach(async () => {
  await engine.close();
});

describe("questionnaire seed database configuration", () => {
  it.each([
    ["localhost", "postgresql://fake-user:fake-password@localhost:5432/test_db"],
    ["IPv4 loopback", "postgres://fake-user:fake-password@127.0.0.1:5432/test_db"],
    ["IPv6 loopback", "postgresql://fake-user:fake-password@[::1]:5432/test_db"],
  ])("accepts %s", (_host, connectionString) => {
    expect(resolveQuestionnaireSeedConfig(connectionString, "test")).toEqual({ connectionString });
  });

  it.each([
    ["remote host", "postgresql://fake-user:fake-password@remote.example/test_db"],
    ["host override", "postgresql://fake-user:fake-password@localhost/test_db?host=remote.example"],
    ["malformed URL", "postgresql://fake-user:fake-password@localhost:invalid/test_db"],
    ["non-PostgreSQL scheme", "mysql://fake-user:fake-password@localhost/test_db"],
  ])("rejects %s with a generic error", (_case, connectionString) => {
    expectSafeConfigError(connectionString, "test", localDatabaseUrlError);
  });

  it("rejects production without exposing credentials", () => {
    expectSafeConfigError(
      "postgresql://fake-user:fake-password@localhost/test_db",
      "production",
      productionDatabaseError,
    );
  });
});

describe("questionnaire contracts", () => {
  it("seeds shared defaults idempotently with stable SHA-256 hashes and no Tichá mapping", async () => {
    await seedSharedQuestionnaires(db);
    const firstHash = questionnaireContentHash(validDefinition);
    await seedSharedQuestionnaires(db);
    const templates = await engine.query<{ count: string }>("SELECT count(*)::text AS count FROM questionnaire_templates");
    const mappings = await engine.query<{ promotion_type: string; mapping_mode: string }>(
      "SELECT promotion_type, mapping_mode FROM questionnaire_type_mappings WHERE workspace_id IS NULL ORDER BY promotion_type",
    );
    const seeded = (await engine.query<{ key: string; status: string; content_hash: string }>(
      `SELECT t.template_key AS key, v.status, v.content_hash
         FROM questionnaire_templates t JOIN questionnaire_template_versions v ON v.template_id = t.id
        ORDER BY t.template_key`,
    )).rows;
    expect(templates.rows[0].count).toBe("4");
    expect(mappings.rows).toEqual([
      { promotion_type: "CDU", mapping_mode: "TEMPLATE" },
      { promotion_type: "Info o letaku", mapping_mode: "NONE" },
    ]);
    expect(seeded.map(({ key, status }) => [key, status])).toEqual([
      ["cdu", "PUBLISHED"],
      ["cdu-pos", "PUBLISHED"],
      ["letakova-akce", "DRAFT"],
      ["ukol", "DRAFT"],
    ]);
    expect(seeded.every((item) => /^[0-9a-f]{64}$/.test(item.content_hash))).toBe(true);
    expect(questionnaireContentHash({ questions: validDefinition.questions, title: validDefinition.title })).toBe(firstHash);
    expect(await getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "Ticha promocni akce")).toMatchObject({
      configured: false, mode: null, source: null,
    });
  });

  it("prefers a workspace override and restores the shared default when the override is removed", async () => {
    await seedSharedQuestionnaires(db);
    const shared = await getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "CDU");
    expect(shared).toMatchObject({ configured: true, source: "AGENCY", mode: "TEMPLATE", templateKey: "cdu" });
    const created = await createQuestionnaire(db, adminA, {
      workspaceId: workspaceA, key: "workspace-cdu", name: "Klientské CDU", definition: parsedValidDefinition,
    });
    await updateQuestionnaireVersion(db, adminA, created.versionId, {
      expectedVersion: 1, definition: parsedValidDefinition,
    });
    await publishQuestionnaireVersion(db, adminA, created.versionId, 2);
    await setQuestionnaireMapping(db, adminA, {
      workspaceId: workspaceA, promotionType: "CDU", mode: "TEMPLATE",
      templateId: created.templateId, templateVersionId: created.versionId,
    });
    await expect(getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "CDU")).resolves.toMatchObject({
      source: "WORKSPACE", templateId: created.templateId,
    });
    await setQuestionnaireMapping(db, adminA, {
      workspaceId: workspaceA, promotionType: "CDU", mode: "INHERIT",
    });
    await expect(getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "CDU")).resolves.toMatchObject({
      source: "AGENCY", templateKey: "cdu",
    });
  });

  it("lets explicit workspace NONE override the global mapping", async () => {
    await seedSharedQuestionnaires(db);
    await setQuestionnaireMapping(db, adminA, {
      workspaceId: workspaceA, promotionType: "CDU", mode: "NONE",
    });
    await expect(getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "CDU")).resolves.toMatchObject({
      configured: true, source: "WORKSPACE", mode: "NONE", templateId: null, templateVersionId: null,
    });
  });

  it("keeps Tichá promoce unconfigured until an administrator explicitly chooses NONE", async () => {
    await seedSharedQuestionnaires(db);
    await expect(getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "Ticha promocni akce")).resolves.toMatchObject({
      configured: false, source: null, mode: null,
    });
    await setQuestionnaireMapping(db, adminA, {
      workspaceId: workspaceA, promotionType: "Ticha promocni akce", mode: "NONE",
    });
    await expect(getEffectiveQuestionnaireMapping(db, adminA, workspaceA, "Ticha promocni akce")).resolves.toMatchObject({
      configured: true, source: "WORKSPACE", mode: "NONE",
    });
  });

  it("denies reader writes and hides other workspaces and their template versions", async () => {
    await seedSharedQuestionnaires(db);
    await expect(listQuestionnaires(db, adminA, workspaceB)).rejects.toBeInstanceOf(QuestionnaireAccessError);
    await expect(createQuestionnaire(db, requesterA, {
      workspaceId: workspaceA, key: "requester-template", name: "Forbidden", definition: parsedValidDefinition,
    })).rejects.toBeInstanceOf(QuestionnaireForbiddenError);
    await expect(createQuestionnaire(db, readerA, {
      workspaceId: workspaceA, key: "reader-template", name: "Forbidden", definition: parsedValidDefinition,
    })).rejects.toBeInstanceOf(QuestionnaireForbiddenError);
    await expect(setQuestionnaireMapping(db, requesterA, {
      workspaceId: workspaceA, promotionType: "CDU", mode: "NONE",
    })).rejects.toBeInstanceOf(QuestionnaireForbiddenError);
    await expect(setQuestionnaireMapping(db, readerA, {
      workspaceId: workspaceA, promotionType: "CDU", mode: "NONE",
    })).rejects.toBeInstanceOf(QuestionnaireForbiddenError);
    const foreign = await createQuestionnaire(db, adminB, {
      workspaceId: workspaceB, key: "foreign-template", name: "Foreign", definition: parsedValidDefinition,
    });
    await expect(updateQuestionnaireVersion(db, adminA, foreign.versionId, {
      expectedVersion: 1, definition: parsedValidDefinition,
    })).rejects.toBeInstanceOf(QuestionnaireNotFoundError);
  });

  it("lists shared and own templates without exposing another workspace", async () => {
    await seedSharedQuestionnaires(db);
    await createQuestionnaire(db, adminA, {
      workspaceId: workspaceA, key: "only-a", name: "A only", definition: parsedValidDefinition,
    });
    const publishedOwn = await createQuestionnaire(db, adminA, {
      workspaceId: workspaceA, key: "published-a", name: "Published A", definition: parsedValidDefinition,
    });
    await updateQuestionnaireVersion(db, adminA, publishedOwn.versionId, {
      expectedVersion: 1, definition: parsedValidDefinition,
    });
    await publishQuestionnaireVersion(db, adminA, publishedOwn.versionId, 2);
    await createQuestionnaire(db, adminB, {
      workspaceId: workspaceB, key: "only-b", name: "B only", definition: parsedValidDefinition,
    });
    const visible = await listQuestionnaires(db, readerA, workspaceA);
    expect(visible.map((template) => template.key)).toEqual(["cdu", "cdu-pos", "only-a", "published-a"]);
    expect(visible.map((template) => template.name)).toEqual(["CDU", "CDU s POS", "A only", "Published A"]);
    expect(visible.some((template) => ["letakova-akce", "ukol"].includes(template.key))).toBe(false);
    expect(visible.every((template) => template.scope === "AGENCY" || template.workspaceId === workspaceA)).toBe(true);
    expect(visible[0].versions[0]).not.toHaveProperty("definition");
    expect(visible.find((template) => template.key === "only-a")?.versions.map((version) => version.status)).toEqual(["DRAFT"]);
    expect(visible.find((template) => template.key === "published-a")?.versions.map((version) => version.status)).toEqual([
      "PUBLISHED",
    ]);
    expect(visible.filter((template) => template.scope === "AGENCY")
      .flatMap((template) => template.versions).every((version) => version.status === "PUBLISHED")).toBe(true);
  });

  it("reads shared and own versions for workspace members without disclosing foreign versions", async () => {
    await seedSharedQuestionnaires(db);
    const own = await createQuestionnaire(db, adminA, {
      workspaceId: workspaceA, key: "readable-draft", name: "Readable draft", definition: parsedValidDefinition,
    });
    const foreign = await createQuestionnaire(db, adminB, {
      workspaceId: workspaceB, key: "private-draft", name: "Private draft", definition: parsedValidDefinition,
    });
    await expect(getQuestionnaireVersion(db, readerA, workspaceA, own.versionId)).resolves.toMatchObject({
      id: own.versionId, scope: "WORKSPACE", status: "DRAFT", definition: parsedValidDefinition,
    });
    const shared = (await listQuestionnaires(db, readerA, workspaceA)).find((template) => template.scope === "AGENCY");
    await expect(getQuestionnaireVersion(db, readerA, workspaceA, shared!.versions[0].id)).resolves.toMatchObject({
      scope: "AGENCY", status: "PUBLISHED",
    });
    const sharedDraft = (await engine.query<{ id: string }>(
      `SELECT v.id FROM questionnaire_template_versions v
         JOIN questionnaire_templates t ON t.id = v.template_id
        WHERE t.scope = 'AGENCY' AND v.status = 'DRAFT' LIMIT 1`,
    )).rows[0];
    expect(sharedDraft).toBeDefined();
    await expect(getQuestionnaireVersion(db, readerA, workspaceA, sharedDraft.id))
      .rejects.toBeInstanceOf(QuestionnaireNotFoundError);
    await expect(getQuestionnaireVersion(db, readerA, workspaceA, foreign.versionId))
      .rejects.toBeInstanceOf(QuestionnaireNotFoundError);
  });

  it("rejects missing question references, self/cyclic dependencies, and invalid option IDs", () => {
    const base = { title: "Podmínky", questions: [
      { id: questionA, type: "yesNo", label: "A", required: false },
      { id: questionB, type: "yesNo", label: "B", required: false },
    ] };
    const withConditions = (conditionA: unknown, conditionB: unknown) => ({
      title: base.title,
      questions: [
        { ...base.questions[0], ...(conditionA ? { condition: conditionA } : {}) },
        { ...base.questions[1], ...(conditionB ? { condition: conditionB } : {}) },
      ],
    });
    expect(questionnaireDefinitionSchema.safeParse(withConditions(undefined, {
      op: "equals", questionId: "40000000-0000-4000-8000-000000000099", value: true,
    })).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse(withConditions(
      { op: "isEmpty", questionId: questionB }, undefined,
    )).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse({
      title: "Vnořená dopředná reference",
      questions: [
        { id: questionA, type: "yesNo", label: "A", required: false,
          condition: { op: "and", conditions: [
            { op: "equals", questionId: questionB, value: true },
            { op: "or", conditions: [
              { op: "isEmpty", questionId: questionB },
              { op: "equals", questionId: questionB, value: false },
            ] },
          ] } },
        { id: questionB, type: "yesNo", label: "B", required: false },
      ],
    }).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse(withConditions(
      { op: "isEmpty", questionId: questionB },
      { op: "isEmpty", questionId: questionA },
    )).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse(withConditions(
      { op: "isEmpty", questionId: questionA }, undefined,
    )).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse({
      title: "Neplatná možnost",
      questions: [
        { id: questionA, type: "singleChoice", label: "Volba", required: false,
          options: [{ id: optionA, label: "Ano" }] },
        { id: questionB, type: "yesNo", label: "Závislá", required: false,
          condition: { op: "equals", questionId: questionA, value: optionB } },
      ],
    }).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse({
      title: "Složené podmínky",
      questions: [
        { id: questionA, type: "multiChoice", label: "Důvody", required: false,
          options: [{ id: optionA, label: "Nedostatek" }, { id: optionB, label: "Jiné" }] },
        { id: questionB, type: "yesNo", label: "Následující", required: false,
          condition: { op: "and", conditions: [
            { op: "includes", questionId: questionA, optionId: optionA },
            { op: "or", conditions: [
              { op: "includes", questionId: questionA, optionId: optionB },
              { op: "isEmpty", questionId: questionA },
            ] },
          ] } },
      ],
    }).success).toBe(true);
    expect(questionnaireDefinitionSchema.safeParse({
      title: "Neplatný operator",
      questions: [{ id: questionA, type: "yesNo", label: "A", required: false,
        condition: { op: "eval", value: "true" } }],
    }).success).toBe(false);
  });

  it("allows draft edits, detects stale state, then makes published versions immutable", async () => {
    const created = await createQuestionnaire(db, adminA, {
      workspaceId: workspaceA, key: "mutable", name: "Mutable", definition: parsedValidDefinition,
    });
    const changedDefinition = questionnaireDefinitionSchema.parse({ ...validDefinition, title: "Upravená kontrola" });
    const changed = await updateQuestionnaireVersion(db, adminA, created.versionId, {
      expectedVersion: 1, definition: changedDefinition,
    });
    expect(changed.lockVersion).toBe(2);
    expect(changed.contentHash).toBe(questionnaireContentHash(changedDefinition));
    await expect(updateQuestionnaireVersion(db, adminA, created.versionId, {
      expectedVersion: 1, definition: parsedValidDefinition,
    })).rejects.toBeInstanceOf(QuestionnaireConflictError);
    const published = await publishQuestionnaireVersion(db, adminA, created.versionId, 2);
    expect(published.lockVersion).toBe(3);
    await expect(publishQuestionnaireVersion(db, adminA, created.versionId, 3)).rejects.toBeInstanceOf(QuestionnaireConflictError);
    await expect(engine.query(
      "UPDATE questionnaire_template_versions SET definition = '{}'::jsonb WHERE id = $1",
      [created.versionId],
    )).rejects.toThrow("published questionnaire versions are immutable");
    await expect(engine.query(
      "DELETE FROM questionnaire_template_versions WHERE id = $1",
      [created.versionId],
    )).rejects.toThrow("immutable");
    await expect(engine.query(
      "UPDATE questionnaire_templates SET name = 'mutated' WHERE id = $1",
      [created.templateId],
    )).rejects.toThrow("template identity is immutable");
    expect(questionnaireContentHash(changedDefinition)).toBe(questionnaireContentHash({
      questions: changedDefinition.questions, title: changedDefinition.title,
    }));
  });
});