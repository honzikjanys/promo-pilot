import { describe, expect, it } from "vitest";
import { getQuestionnairePreviewState, isPreviewAnswerEmpty, isPreviewAnswerOutOfBounds, evaluateQuestionnaireCondition } from "@/lib/questionnaire-preview";
import { questionnaireDefinitionSchema, type QuestionnaireCondition, type QuestionnaireDefinition } from "@/lib/questionnaire-service";
import { createConditionGroup, createGroupLeaf } from "@/lib/questionnaire-condition-editor-model";

const questionId = "10000000-0000-4000-8000-000000000001";
const questionIdB = "10000000-0000-4000-8000-000000000002";
const questionIdC = "10000000-0000-4000-8000-000000000003";
const optionId = "20000000-0000-4000-8000-000000000001";

describe("questionnaire preview conditions", () => {
  it("evaluates nested and/or, equals, includes, and isEmpty without code execution", () => {
    const condition: QuestionnaireCondition = {
      op: "and",
      conditions: [
        { op: "equals", questionId, value: true },
        {
          op: "or",
          conditions: [
            { op: "includes", questionId: questionIdB, optionId },
            { op: "isEmpty", questionId: questionIdC },
          ],
        },
      ],
    };
    expect(evaluateQuestionnaireCondition(condition, {
      [questionId]: true,
      [questionIdB]: [optionId],
    })).toBe(true);
    expect(evaluateQuestionnaireCondition(condition, {
      [questionId]: true,
      [questionIdB]: [],
      [questionIdC]: "  ",
    })).toBe(true);
    expect(evaluateQuestionnaireCondition(condition, {
      [questionId]: false,
      [questionIdC]: "",
    })).toBe(false);
  });

  it("ignores required questions hidden by their condition", () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Náhled",
      questions: [
        { id: questionId, type: "yesNo", label: "Provedeno?", required: true },
        {
          id: questionIdB, type: "text", label: "Důvod", required: true,
          condition: { op: "equals", questionId, value: false },
        },
      ],
    });
    expect(getQuestionnairePreviewState(definition, { [questionId]: true })).toEqual({
      visibleQuestionIds: [questionId],
      unansweredRequiredQuestionIds: [],
      invalidAnswerQuestionIds: [],
    });
    expect(getQuestionnairePreviewState(definition, { [questionId]: false })).toEqual({
      visibleQuestionIds: [questionId, questionIdB],
      unansweredRequiredQuestionIds: [questionIdB],
      invalidAnswerQuestionIds: [],
    });
  });

  it("does not use stale answers from questions hidden by an earlier answer", () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Skryté odpovědi",
      questions: [
        { id: questionId, type: "yesNo", label: "Zobrazit důvod?", required: false },
        { id: questionIdB, type: "yesNo", label: "Důvod uveden?", required: true,
          condition: { op: "equals", questionId, value: true } },
        { id: questionIdC, type: "text", label: "Detail", required: false,
          condition: { op: "equals", questionId: questionIdB, value: true } },
      ],
    });
    expect(getQuestionnairePreviewState(definition, {
      [questionId]: false,
      [questionIdB]: true,
      [questionIdC]: "starší odpověď",
    })).toEqual({
      visibleQuestionIds: [questionId],
      unansweredRequiredQuestionIds: [],
      invalidAnswerQuestionIds: [],
    });
  });

  it("treats whitespace and empty selections as empty, but false and zero as answers", () => {
    expect(isPreviewAnswerEmpty(undefined)).toBe(true);
    expect(isPreviewAnswerEmpty(null)).toBe(true);
    expect(isPreviewAnswerEmpty("  \t")).toBe(true);
    expect(isPreviewAnswerEmpty([])).toBe(true);
    expect(isPreviewAnswerEmpty(false)).toBe(false);
    expect(isPreviewAnswerEmpty(0)).toBe(false);
    expect(evaluateQuestionnaireCondition({ op: "notEquals", questionId, value: true }, {})).toBe(false);
  });

  it("matches explicit empty-string equality but not an unset answer", () => {
    const equalsEmpty = { op: "equals", questionId, value: "" } as const;
    const notEqualsEmpty = { op: "notEquals", questionId, value: "" } as const;
    expect(evaluateQuestionnaireCondition(equalsEmpty, { [questionId]: "" })).toBe(true);
    expect(evaluateQuestionnaireCondition(equalsEmpty, {})).toBe(false);
    expect(evaluateQuestionnaireCondition(equalsEmpty, { [questionId]: undefined })).toBe(false);
    expect(evaluateQuestionnaireCondition(notEqualsEmpty, { [questionId]: "" })).toBe(false);
    expect(evaluateQuestionnaireCondition(notEqualsEmpty, {})).toBe(false);
    expect(evaluateQuestionnaireCondition(notEqualsEmpty, { [questionId]: "vyplněno" })).toBe(true);
  });

  it("evaluates flat groups using all/any semantics", () => {
    const all = {
      op: "and",
      conditions: [
        { op: "equals", questionId, value: "" },
        { op: "isEmpty", questionId: questionIdB },
      ],
    } satisfies QuestionnaireCondition;
    const any = { ...all, op: "or" } satisfies QuestionnaireCondition;
    expect(evaluateQuestionnaireCondition(all, { [questionId]: "", [questionIdB]: "odpověď" })).toBe(false);
    expect(evaluateQuestionnaireCondition(any, { [questionId]: "", [questionIdB]: "odpověď" })).toBe(true);
    expect(evaluateQuestionnaireCondition(all, { [questionId]: "", [questionIdB]: "" })).toBe(true);
  });

  it("initializes valid groups for multiChoice and scalar sources", () => {
    const multiChoice: QuestionnaireDefinition["questions"][number] = {
      id: questionId, type: "multiChoice", label: "Vybrané možnosti", required: false,
      options: [{ id: optionId, label: "Možnost A" }],
    };
    const scalar: QuestionnaireDefinition["questions"][number] = {
      id: questionIdB, type: "number", label: "Počet", required: false,
    };

    const multiChoiceGroup = createConditionGroup("or", [multiChoice]);
    const scalarGroup = createConditionGroup("and", [scalar]);

    expect(multiChoiceGroup).toEqual({
      op: "or",
      conditions: [
        { op: "includes", questionId, optionId },
        { op: "isEmpty", questionId },
      ],
    });
    expect(scalarGroup).toEqual({
      op: "and",
      conditions: [
        { op: "isEmpty", questionId: questionIdB },
        { op: "isEmpty", questionId: questionIdB },
      ],
    });
    for (const group of [multiChoiceGroup, scalarGroup]) {
      expect(group?.conditions).toHaveLength(2);
      expect(group?.conditions.every((condition) => !("conditions" in condition))).toBe(true);
    }
    expect(questionnaireDefinitionSchema.safeParse({
      title: "Výchozí skupina",
      questions: [multiChoice, { id: questionIdC, type: "text", label: "Cíl", condition: multiChoiceGroup }],
    }).success).toBe(true);
    expect(evaluateQuestionnaireCondition(scalarGroup!, { [questionIdB]: undefined })).toBe(true);
    expect(evaluateQuestionnaireCondition(scalarGroup!, { [questionIdB]: 0 })).toBe(false);
    expect(evaluateQuestionnaireCondition(multiChoiceGroup!, { [questionId]: [optionId] })).toBe(true);
    expect(evaluateQuestionnaireCondition(multiChoiceGroup!, { [questionId]: [] })).toBe(true);
    expect(evaluateQuestionnaireCondition(multiChoiceGroup!, { [questionId]: [questionIdB] })).toBe(false);
  });

  it("evaluates initialized multiChoice groups against array answers and refuses invalid defaults", () => {
    const multiChoice: QuestionnaireDefinition["questions"][number] = {
      id: questionId, type: "multiChoice", label: "Vybrané možnosti", required: false,
      options: [{ id: optionId, label: "Možnost A" }],
    };
    const group = createConditionGroup("or", [multiChoice]);
    expect(group).not.toBeNull();
    if (!group) throw new Error("Expected a group for a multiChoice question with options.");

    expect(evaluateQuestionnaireCondition(group, { [questionId]: [optionId] })).toBe(true);
    expect(evaluateQuestionnaireCondition(group, { [questionId]: [] })).toBe(true);
    expect(evaluateQuestionnaireCondition(group, { [questionId]: [questionIdB] })).toBe(false);
    expect(createConditionGroup("or", [{ ...multiChoice, options: [] }])).toBeNull();
    expect(createConditionGroup("or", [{ ...multiChoice, type: "photo", options: undefined }])).toBeNull();
    expect(createGroupLeaf([{ ...multiChoice, options: [] }])).toEqual({ op: "isEmpty", questionId });
  });

  it("requires a required checkbox to be checked while accepting a false yes/no answer", () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Povinné odpovědi",
      questions: [
        { id: questionId, type: "yesNo", label: "Provedeno?", required: true },
        { id: questionIdB, type: "checkbox", label: "Potvrzuji", required: true },
      ],
    });
    expect(getQuestionnairePreviewState(definition, { [questionId]: false, [questionIdB]: false })
      .unansweredRequiredQuestionIds).toEqual([questionIdB]);
    expect(getQuestionnairePreviewState(definition, { [questionId]: false, [questionIdB]: true })
      .unansweredRequiredQuestionIds).toEqual([]);
  });

  it("accepts numeric units and bounds, and rejects bounds on other types or an inverted range", () => {
    const numeric = { id: questionId, type: "decimal", label: "Hmotnost", unit: "kg", min: 0, max: 12.5 };
    expect(questionnaireDefinitionSchema.safeParse({ title: "Rozsah", questions: [numeric] }).success).toBe(true);
    expect(questionnaireDefinitionSchema.safeParse({ title: "Rozsah", questions: [{ ...numeric, min: 13 }] }).success).toBe(false);
    expect(questionnaireDefinitionSchema.safeParse({ title: "Rozsah", questions: [{ ...numeric, type: "text" }] }).success).toBe(false);
  });

  it("marks numeric preview answers outside inclusive minimum and maximum", () => {
    const question = questionnaireDefinitionSchema.parse({
      title: "Meze", questions: [{ id: questionId, type: "number", label: "Počet", min: 2, max: 8 }],
    }).questions[0];
    if (question.type !== "number") throw new Error("Expected a numeric question.");
    expect(isPreviewAnswerOutOfBounds(question, 1)).toBe(true);
    expect(isPreviewAnswerOutOfBounds(question, 9)).toBe(true);
    expect(isPreviewAnswerOutOfBounds(question, 2)).toBe(false);
    expect(isPreviewAnswerOutOfBounds(question, 8)).toBe(false);
    expect(isPreviewAnswerOutOfBounds(question, undefined)).toBe(false);
    expect(isPreviewAnswerOutOfBounds(question, 1.5)).toBe(true);
    expect(isPreviewAnswerOutOfBounds(question, 8.5)).toBe(true);
    expect(isPreviewAnswerOutOfBounds(question, Number.POSITIVE_INFINITY)).toBe(true);
    const decimalQuestion = questionnaireDefinitionSchema.parse({
      title: "Desetinné meze", questions: [{ id: questionId, type: "decimal", label: "Váha", min: 1, max: 8 }],
    }).questions[0];
    expect(isPreviewAnswerOutOfBounds(decimalQuestion, 1.5)).toBe(false);
    expect(isPreviewAnswerOutOfBounds(decimalQuestion, 8.5)).toBe(true);
    expect(isPreviewAnswerOutOfBounds({ ...decimalQuestion, min: undefined, max: undefined }, Number.POSITIVE_INFINITY)).toBe(true);
  });

  it("reports invalid numeric answers separately from unanswered required questions", () => {
    const definition = questionnaireDefinitionSchema.parse({
      title: "Neplatná odpověď", questions: [{ id: questionId, type: "number", label: "Počet", required: true }],
    });
    expect(getQuestionnairePreviewState(definition, { [questionId]: 1.5 })).toEqual({
      visibleQuestionIds: [questionId],
      unansweredRequiredQuestionIds: [],
      invalidAnswerQuestionIds: [questionId],
    });
  });
});