import type { QuestionnaireCondition, QuestionnaireDefinition } from "@/lib/questionnaire-service";

export type PreviewAnswer = string | number | boolean | string[] | null | undefined;
export type PreviewAnswers = Record<string, PreviewAnswer>;
export function isPreviewAnswerOutOfBounds(
  question: QuestionnaireDefinition["questions"][number],
  answer: PreviewAnswer,
): boolean {
  if (question.type !== "number" && question.type !== "decimal") return false;
  if (typeof answer !== "number") return false;
  return !Number.isFinite(answer)
    || (question.type === "number" && !Number.isInteger(answer))
    || (question.min !== undefined && answer < question.min)
    || (question.max !== undefined && answer > question.max);
}

export function isPreviewAnswerEmpty(answer: PreviewAnswer): boolean {
  if (answer === null || answer === undefined) return true;
  if (typeof answer === "string") return answer.trim().length === 0;
  if (Array.isArray(answer)) return answer.length === 0;
  return false;
}

export function evaluateQuestionnaireCondition(
  condition: QuestionnaireCondition,
  answers: PreviewAnswers,
): boolean {
  if ("conditions" in condition) {
    if (condition.op === "and") return condition.conditions.every((child) => evaluateQuestionnaireCondition(child, answers));
    return condition.conditions.some((child) => evaluateQuestionnaireCondition(child, answers));
  }

  const answer = answers[condition.questionId];
  switch (condition.op) {
    case "isEmpty":
      return isPreviewAnswerEmpty(answer);
    case "equals":
      return answer !== undefined && answer === condition.value;
    case "notEquals":
      return !isPreviewAnswerEmpty(answer) && answer !== condition.value;
    case "includes":
      return Array.isArray(answer) && answer.includes(condition.optionId);
  }
}

export function getQuestionnairePreviewState(
  definition: QuestionnaireDefinition,
  answers: PreviewAnswers,
): { visibleQuestionIds: string[]; unansweredRequiredQuestionIds: string[]; invalidAnswerQuestionIds: string[] } {
  const visibleQuestionIds: string[] = [];
  const unansweredRequiredQuestionIds: string[] = [];
  const invalidAnswerQuestionIds: string[] = [];
  const visibleAnswers: PreviewAnswers = {};

  for (const question of definition.questions) {
    if (question.condition && !evaluateQuestionnaireCondition(question.condition, visibleAnswers)) continue;
    visibleQuestionIds.push(question.id);
    const answer = answers[question.id];
    if (answer !== undefined) visibleAnswers[question.id] = answer;
    if (isPreviewAnswerOutOfBounds(question, answer)) invalidAnswerQuestionIds.push(question.id);
    if (question.required
      && (isPreviewAnswerEmpty(answer) || (question.type === "checkbox" && answer !== true))) {
      unansweredRequiredQuestionIds.push(question.id);
    }
  }

  return {
    visibleQuestionIds,
    unansweredRequiredQuestionIds,
    invalidAnswerQuestionIds,
  };
}