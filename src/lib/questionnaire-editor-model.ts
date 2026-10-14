import type { QuestionnaireDefinition } from "@/lib/questionnaire-definition";

type Question = QuestionnaireDefinition["questions"][number];
type QuestionType = Question["type"];

export function questionTypeChangeWarning(question: Question, nextType: QuestionType): string | null {
  if (question.type === nextType) return null;

  const removedData: string[] = [];
  if (isChoiceType(question.type) && !isChoiceType(nextType) && question.options?.length) {
    removedData.push(`možnosti odpovědi (${question.options.map((option) => option.label).join(", ")})`);
  }
  if (isNumericType(question.type) && !isNumericType(nextType)) {
    if (question.unit) removedData.push(`jednotku ${question.unit}`);
    if (question.min !== undefined) removedData.push(`minimum ${question.min}`);
    if (question.max !== undefined) removedData.push(`maximum ${question.max}`);
  }
  if (removedData.length === 0) return null;
  return `Změna typu odstraní ${removedData.join(", ")}. Pokračovat?`;
}

export function changeQuestionType(
  question: Question,
  nextType: QuestionType,
  confirmed: boolean,
  newOptionId: string,
): Question {
  if (questionTypeChangeWarning(question, nextType) && !confirmed) return question;
  if (question.type === nextType) return question;

  const options = isChoiceType(nextType)
    ? (isChoiceType(question.type) && question.options?.length
      ? question.options
      : [{ id: newOptionId, label: "Možnost 1" }])
    : undefined;
  const numeric = isNumericType(nextType);
  return {
    ...question,
    type: nextType,
    options,
    unit: numeric ? question.unit : undefined,
    min: numeric ? question.min : undefined,
    max: numeric ? question.max : undefined,
  };
}

function isChoiceType(type: QuestionType): boolean {
  return type === "singleChoice" || type === "multiChoice";
}

function isNumericType(type: QuestionType): boolean {
  return type === "number" || type === "decimal";
}