import { z } from "zod";

export const promotionTypes = [
  "CDU",
  "Letakova akce",
  "Ukol",
  "Info o letaku",
  "Ticha promocni akce",
] as const;

const scalarSchema = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const questionnaireConditionSchema: z.ZodType<QuestionnaireCondition> = z.lazy(() =>
  z.discriminatedUnion("op", [
    z.object({ op: z.literal("equals"), questionId: z.uuid(), value: scalarSchema }).strict(),
    z.object({ op: z.literal("notEquals"), questionId: z.uuid(), value: scalarSchema }).strict(),
    z.object({ op: z.literal("includes"), questionId: z.uuid(), optionId: z.uuid() }).strict(),
    z.object({ op: z.literal("isEmpty"), questionId: z.uuid() }).strict(),
    z.object({ op: z.literal("and"), conditions: z.array(questionnaireConditionSchema).min(2).max(20) }).strict(),
    z.object({ op: z.literal("or"), conditions: z.array(questionnaireConditionSchema).min(2).max(20) }).strict(),
  ]),
);

export type QuestionnaireCondition =
  | { op: "equals" | "notEquals"; questionId: string; value: string | number | boolean | null }
  | { op: "includes"; questionId: string; optionId: string }
  | { op: "isEmpty"; questionId: string }
  | { op: "and" | "or"; conditions: QuestionnaireCondition[] };

const optionSchema = z.object({
  id: z.uuid(),
  label: z.string().trim().min(1).max(200),
}).strict();

const questionSchema = z.object({
  id: z.uuid(),
  type: z.enum(["yesNo", "number", "decimal", "singleChoice", "multiChoice", "text", "checkbox", "photo"]),
  label: z.string().trim().min(1).max(500),
  helpText: z.string().max(2000).optional(),
  required: z.boolean().default(false),
  options: z.array(optionSchema).max(100).optional(),
  unit: z.string().trim().min(1).max(50).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  condition: questionnaireConditionSchema.optional(),
}).strict();

export const questionnaireDefinitionSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  questions: z.array(questionSchema).max(200),
}).strict().superRefine((definition, context) => {
  const questions = new Map<string, (typeof definition.questions)[number]>();
  const questionIndexes = new Map<string, number>();
  const optionIds = new Set<string>();
  for (const [index, question] of definition.questions.entries()) {
    if (questions.has(question.id)) {
      context.addIssue({ code: "custom", path: ["questions", index, "id"], message: "ID otázky není jedinečné." });
    }
    questions.set(question.id, question);
    questionIndexes.set(question.id, index);
    if (["singleChoice", "multiChoice"].includes(question.type) && !question.options?.length) {
      context.addIssue({ code: "custom", path: ["questions", index, "options"], message: "Výběrová otázka musí mít alespoň jednu možnost." });
    }
    if (!["singleChoice", "multiChoice"].includes(question.type) && question.options !== undefined) {
      context.addIssue({ code: "custom", path: ["questions", index, "options"], message: "Tento typ otázky možnosti nepodporuje." });
    }
    if (!["number", "decimal"].includes(question.type)
      && (question.unit !== undefined || question.min !== undefined || question.max !== undefined)) {
      context.addIssue({ code: "custom", path: ["questions", index], message: "Jednotku a číselné meze podporují pouze číselné otázky." });
    }
    if (question.min !== undefined && question.max !== undefined && question.min > question.max) {
      context.addIssue({ code: "custom", path: ["questions", index, "max"], message: "Maximum musí být větší nebo rovno minimu." });
    }
    if (question.type === "number") {
      if (question.min !== undefined && !Number.isInteger(question.min)) {
        context.addIssue({ code: "custom", path: ["questions", index, "min"], message: "Minimum musí být celé číslo." });
      }
      if (question.max !== undefined && !Number.isInteger(question.max)) {
        context.addIssue({ code: "custom", path: ["questions", index, "max"], message: "Maximum musí být celé číslo." });
      }
    }
    for (const option of question.options ?? []) {
      if (optionIds.has(option.id)) {
        context.addIssue({ code: "custom", path: ["questions", index, "options"], message: "ID možnosti není v šabloně jedinečné." });
      }
      optionIds.add(option.id);
    }
  }

  const edges = new Map<string, Set<string>>();
  const inspectCondition = (condition: QuestionnaireCondition, dependentId: string, path: (string | number)[]) => {
    if ("conditions" in condition) {
      condition.conditions.forEach((child, index) => inspectCondition(child, dependentId, [...path, "conditions", index]));
      return;
    }
    const referenced = questions.get(condition.questionId);
    if (!referenced) {
      context.addIssue({ code: "custom", path, message: "Podmínka odkazuje na neexistující otázku." });
      return;
    }
    if (condition.questionId === dependentId) {
      context.addIssue({ code: "custom", path, message: "Otázka nemůže záviset sama na sobě." });
    }
    if ((questionIndexes.get(condition.questionId) ?? Number.MAX_SAFE_INTEGER)
      >= (questionIndexes.get(dependentId) ?? Number.MIN_SAFE_INTEGER)) {
      context.addIssue({ code: "custom", path, message: "Podmínka musí odkazovat pouze na předchozí otázky." });
    }
    const dependencies = edges.get(dependentId) ?? new Set<string>();
    dependencies.add(condition.questionId);
    edges.set(dependentId, dependencies);

    if (condition.op === "includes") {
      if (referenced.type !== "multiChoice" || !referenced.options?.some((option) => option.id === condition.optionId)) {
        context.addIssue({ code: "custom", path, message: "Podmínka obsahuje neplatnou možnost nebo typ otázky." });
      }
    } else if (condition.op === "equals" || condition.op === "notEquals") {
      if (["singleChoice", "multiChoice"].includes(referenced.type)) {
        if (typeof condition.value !== "string" || !referenced.options?.some((option) => option.id === condition.value)) {
          context.addIssue({ code: "custom", path, message: "Podmínka odkazuje na neplatné ID možnosti." });
        }
      } else if ((["yesNo", "checkbox"].includes(referenced.type) && typeof condition.value !== "boolean")
        || (["number", "decimal"].includes(referenced.type) && typeof condition.value !== "number")
        || (referenced.type === "text" && typeof condition.value !== "string")
        || referenced.type === "photo") {
        context.addIssue({ code: "custom", path, message: "Hodnota podmínky neodpovídá typu odkazované otázky." });
      } else if (referenced.type === "number" && typeof condition.value === "number" && !Number.isInteger(condition.value)) {
        context.addIssue({ code: "custom", path, message: "Hodnota podmínky musí být celé číslo." });
      }
    }
  };

  definition.questions.forEach((question, index) => {
    if (question.condition) inspectCondition(question.condition, question.id, ["questions", index, "condition"]);
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const hasCycle = (questionId: string): boolean => {
    if (visiting.has(questionId)) return true;
    if (visited.has(questionId)) return false;
    visiting.add(questionId);
    for (const dependency of edges.get(questionId) ?? []) {
      if (hasCycle(dependency)) return true;
    }
    visiting.delete(questionId);
    visited.add(questionId);
    return false;
  };
  for (const questionId of questions.keys()) {
    if (hasCycle(questionId)) {
      context.addIssue({ code: "custom", path: ["questions"], message: "Podmínky obsahují cyklus." });
      break;
    }
  }
});

export type QuestionnaireDefinition = z.infer<typeof questionnaireDefinitionSchema>;