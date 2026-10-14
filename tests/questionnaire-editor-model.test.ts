import { describe, expect, it } from "vitest";
import { changeQuestionType, questionTypeChangeWarning } from "@/lib/questionnaire-editor-model";
import type { QuestionnaireDefinition } from "@/lib/questionnaire-definition";

type Question = QuestionnaireDefinition["questions"][number];

const question: Question = {
  id: "10000000-0000-4000-8000-000000000001",
  type: "singleChoice",
  label: "Vystavení",
  helpText: "Zkontrolujte regál",
  required: true,
  options: [
    { id: "20000000-0000-4000-8000-000000000001", label: "Ano" },
    { id: "20000000-0000-4000-8000-000000000002", label: "Ne" },
  ],
};

describe("questionnaire editor type changes", () => {
  it("requires explicit acceptance before removing choice options and leaves a canceled definition untouched", () => {
    expect(questionTypeChangeWarning(question, "text")).toContain("Ano, Ne");
    expect(changeQuestionType(question, "text", false, "30000000-0000-4000-8000-000000000001")).toBe(question);
    expect(changeQuestionType(question, "text", true, "30000000-0000-4000-8000-000000000001")).toMatchObject({
      id: question.id, label: question.label, helpText: question.helpText, required: true, type: "text", options: undefined,
    });
  });

  it("warns about all removed numeric metadata and preserves it between numeric types", () => {
    const numeric: Question = { ...question, type: "number", options: undefined, unit: "ks", min: 1, max: 20 };
    const warning = questionTypeChangeWarning(numeric, "text");
    expect(warning).toContain("jednotku ks");
    expect(warning).toContain("minimum 1");
    expect(warning).toContain("maximum 20");
    expect(changeQuestionType(numeric, "decimal", false, "30000000-0000-4000-8000-000000000001")).toMatchObject({
      id: numeric.id, label: numeric.label, helpText: numeric.helpText, required: true,
      type: "decimal", unit: "ks", min: 1, max: 20,
    });
  });
});