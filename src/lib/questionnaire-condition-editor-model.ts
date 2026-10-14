import type { QuestionnaireCondition, QuestionnaireDefinition } from "@/lib/questionnaire-definition";

type Question = QuestionnaireDefinition["questions"][number];
export type SimpleCondition = Extract<QuestionnaireCondition, { op: "equals" | "notEquals" | "includes" | "isEmpty" }>;

export function compatibleSources(sources: Question[], op: SimpleCondition["op"]): Question[] {
  return sources.filter((source) => source.type !== "photo"
    && (op === "includes" ? source.type === "multiChoice"
      : op === "isEmpty" || source.type !== "multiChoice"));
}

export function makeSimpleCondition(source: Question, op: SimpleCondition["op"]): SimpleCondition {
  if (op === "isEmpty") return { op, questionId: source.id };
  if (op === "includes") return { op, questionId: source.id, optionId: source.options?.[0]?.id ?? "" };
  return { op, questionId: source.id, value: defaultConditionValue(source) };
}

export function createConditionGroup(
  op: "and" | "or",
  sources: Question[],
): Extract<QuestionnaireCondition, { op: "and" | "or" }> | null {
  const source = sources.find((item) => item.type !== "photo"
    && (op === "and" || item.type !== "multiChoice" || Boolean(item.options?.[0]?.id)));
  if (!source) return null;

  if (op === "and") {
    return {
      op,
      conditions: [makeSimpleCondition(source, "isEmpty"), makeSimpleCondition(source, "isEmpty")],
    };
  }

  const firstOp = source.type === "multiChoice" ? "includes" : "equals";
  return {
    op,
    conditions: [makeSimpleCondition(source, firstOp), makeSimpleCondition(source, "isEmpty")],
  };
}

export function createGroupLeaf(sources: Question[]): SimpleCondition | null {
  const source = compatibleSources(sources, "isEmpty")[0];
  return source ? makeSimpleCondition(source, "isEmpty") : null;
}

function defaultConditionValue(question: Question): string | number | boolean {
  if (question.type === "singleChoice" || question.type === "multiChoice") return question.options?.[0]?.id ?? "";
  if (question.type === "yesNo" || question.type === "checkbox") return false;
  if (question.type === "number" || question.type === "decimal") return 0;
  return "";
}