"use client";

import { useEffect, useState } from "react";
import {
  type EffectiveQuestionnaireMapping,
  type QuestionnaireTemplate,
  type QuestionnaireVersionDetails,
} from "@/lib/questionnaire-service";
import { promotionTypes } from "@/lib/questionnaire-definition";
import {
  questionnaireDefinitionSchema,
  type QuestionnaireCondition,
  type QuestionnaireDefinition,
} from "@/lib/questionnaire-definition";
import {
  getQuestionnairePreviewState,
  isPreviewAnswerOutOfBounds,
  type PreviewAnswer,
  type PreviewAnswers,
} from "@/lib/questionnaire-preview";
import { changeQuestionType, questionTypeChangeWarning } from "@/lib/questionnaire-editor-model";
import {
  compatibleSources,
  createConditionGroup,
  createGroupLeaf,
  makeSimpleCondition,
  type SimpleCondition,
} from "@/lib/questionnaire-condition-editor-model";

interface QuestionnaireLibraryProps {
  workspaceId: string;
  workspaceRole: string;
  initialMappings: EffectiveQuestionnaireMapping[];
  mappingOptions: QuestionnaireMappingOption[];
}

export interface QuestionnaireMappingOption {
  templateId: string;
  templateName: string;
  templateKey: string;
  templateScope: "AGENCY" | "WORKSPACE";
  versionId: string;
  versionNo: number;
}

interface QuestionnaireListResponse {
  questionnaires: QuestionnaireTemplate[];
}

interface QuestionnaireVersionResponse {
  version: QuestionnaireVersionDetails;
}

interface QuestionnaireMappingResponse {
  mapping: EffectiveQuestionnaireMapping;
}

interface ErrorResponse {
  error?: { message?: string; fields?: Record<string, string[]> };
}

type Question = QuestionnaireDefinition["questions"][number];
type QuestionType = Question["type"];

const questionTypes: Array<{ value: QuestionType; label: string }> = [
  { value: "yesNo", label: "Ano / Ne" },
  { value: "number", label: "Celé číslo" },
  { value: "decimal", label: "Desetinné číslo" },
  { value: "singleChoice", label: "Jedna možnost" },
  { value: "multiChoice", label: "Více možností" },
  { value: "text", label: "Text" },
  { value: "checkbox", label: "Zaškrtávací pole" },
  { value: "photo", label: "Foto (náhled)" },
];

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null) as T | ErrorResponse | null;
  if (!response.ok) {
    const message = (body as ErrorResponse | null)?.error?.message;
    throw new Error(message ?? `Požadavek se nezdařil (${response.status}).`);
  }
  return body as T;
}

function versionUrl(workspaceId: string, versionId: string): string {
  return `/api/v1/questionnaire-versions/${versionId}?workspaceId=${encodeURIComponent(workspaceId)}`;
}

function templateKeyFromName(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 90) || "dotaznik";
}

export function QuestionnaireLibrary({ workspaceId, workspaceRole, initialMappings, mappingOptions }: QuestionnaireLibraryProps) {
  const canManage = workspaceRole === "client_admin";
  const [mappings, setMappings] = useState(initialMappings);
  const [mappingChoices, setMappingChoices] = useState<Record<string, string>>(() => Object.fromEntries(
    initialMappings.map((mapping) => [mapping.promotionType, getMappingChoice(mapping)]),
  ));
  const [mappingBusy, setMappingBusy] = useState<string | null>(null);
  const [mappingErrors, setMappingErrors] = useState<Record<string, string>>({});
  const [templates, setTemplates] = useState<QuestionnaireTemplate[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [reloadCount, setReloadCount] = useState(0);
  const [selectedVersionId, setSelectedVersionId] = useState("");
  const [selectedVersion, setSelectedVersion] = useState<QuestionnaireVersionDetails | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [versionReload, setVersionReload] = useState(0);
  const [versionError, setVersionError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createKey, setCreateKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [copySource, setCopySource] = useState<QuestionnaireVersionDetails | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  function selectVersion(versionId: string) {
    if (selectedVersionId === versionId) {
      setSelectedVersion(null);
      setVersionError("");
      setVersionLoading(true);
      setVersionReload((count) => count + 1);
      return;
    }
    setSelectedVersionId(versionId);
    setSelectedVersion(null);
    setVersionError("");
    setVersionLoading(true);
  }

  function reloadLibrary() {
    setListError("");
    setListLoading(true);
    setReloadCount((count) => count + 1);
  }

  function reloadSelectedVersion() {
    setVersionError("");
    setVersionLoading(true);
    setVersionReload((count) => count + 1);
  }

  async function saveMapping(promotionType: (typeof promotionTypes)[number], choice: string) {
    if (!canManage || mappingBusy) return;
    setMappingChoices((current) => ({ ...current, [promotionType]: choice }));
    setMappingErrors((current) => ({ ...current, [promotionType]: "" }));
    setMappingBusy(promotionType);
    const selectedOption = choice.startsWith("TEMPLATE:")
      ? mappingOptions.find((option) => option.versionId === choice.slice("TEMPLATE:".length))
      : undefined;
    const body = choice === "NONE"
      ? { workspaceId, promotionType, mode: "NONE" }
      : choice === "INHERIT"
        ? { workspaceId, promotionType, mode: "INHERIT" }
        : selectedOption
          ? {
            workspaceId, promotionType, mode: "TEMPLATE", templateId: selectedOption.templateId,
            templateVersionId: selectedOption.versionId,
          }
          : null;
    try {
      if (!body) throw new Error("Vyberte publikovanou verzi dotazníku.");
      const result = await requestJson<QuestionnaireMappingResponse>("/api/v1/questionnaire-mappings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setMappings((current) => current.map((mapping) => mapping.promotionType === promotionType ? result.mapping : mapping));
      setMappingChoices((current) => ({ ...current, [promotionType]: getMappingChoice(result.mapping) }));
    } catch (error) {
      const currentMapping = mappings.find((mapping) => mapping.promotionType === promotionType);
      setMappingChoices((current) => ({ ...current, [promotionType]: currentMapping ? getMappingChoice(currentMapping) : "INHERIT" }));
      setMappingErrors((current) => ({
        ...current,
        [promotionType]: error instanceof Error ? error.message : "Mapování se nepodařilo uložit.",
      }));
    } finally {
      setMappingBusy(null);
    }
  }

  useEffect(() => {
    let cancelled = false;
    requestJson<QuestionnaireListResponse>(`/api/v1/questionnaires?workspaceId=${encodeURIComponent(workspaceId)}`)
      .then((result) => { if (!cancelled) setTemplates(result.questionnaires); })
      .catch((error: unknown) => { if (!cancelled) setListError(error instanceof Error ? error.message : "Knihovnu se nepodařilo načíst."); })
      .finally(() => { if (!cancelled) setListLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId, reloadCount]);

  useEffect(() => {
    if (!selectedVersionId) return;
    let cancelled = false;
    requestJson<QuestionnaireVersionResponse>(versionUrl(workspaceId, selectedVersionId))
      .then((result) => { if (!cancelled) setSelectedVersion(result.version); })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSelectedVersion(null);
          setVersionError(error instanceof Error ? error.message : "Verzi se nepodařilo načíst.");
        }
      })
      .finally(() => { if (!cancelled) setVersionLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId, selectedVersionId, versionReload]);

  function openCreate(source: QuestionnaireVersionDetails | null = null) {
    setCopySource(source);
    setCreateName(source ? `${source.templateName} – kopie` : "");
    setCreateKey(source ? `${source.templateKey}-kopie`.slice(0, 100) : "");
    setKeyTouched(Boolean(source));
    setCreateError("");
    setCreateOpen(true);
  }

  async function startCopy(template: QuestionnaireTemplate) {
    const publishedVersion = template.versions.find((version) => version.status === "PUBLISHED");
    if (!publishedVersion) return;
    setCreateError("");
    try {
      const result = await requestJson<QuestionnaireVersionResponse>(versionUrl(workspaceId, publishedVersion.id));
      openCreate(result.version);
    } catch (error) {
      setVersionError(error instanceof Error ? error.message : "Sdílenou šablonu se nepodařilo načíst.");
    }
  }

  async function createTemplate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    setCreateBusy(true);
    setCreateError("");
    const name = createName.trim();
    const definition = copySource
      ? { ...copySource.definition, title: name }
      : { title: name, questions: [] };
    try {
      const result = await requestJson<{ questionnaire: { versionId: string } }>("/api/v1/questionnaires", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, key: createKey.trim(), name, definition }),
      });
      setCreateOpen(false);
      selectVersion(result.questionnaire.versionId);
      setListLoading(true);
      setReloadCount((count) => count + 1);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "Šablonu se nepodařilo vytvořit.");
    } finally {
      setCreateBusy(false);
    }
  }

  async function createNextDraft(template: QuestionnaireTemplate) {
    if (!canManage) return;
    setVersionError("");
    try {
      const result = await requestJson<{ version: { id: string } }>(`/api/v1/questionnaires/${template.id}/versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
      selectVersion(result.version.id);
      setListLoading(true);
      setReloadCount((count) => count + 1);
    } catch (error) {
      setVersionError(error instanceof Error ? error.message : "Koncept se nepodařilo založit.");
    }
  }

  return (
    <div className="questionnaire-library">
      <div className="questionnaire-library-heading">
        <div><h2>Šablony</h2><p>Sdílené předlohy a dotazníky tohoto pracovního prostoru.</p></div>
        {canManage && <button className="button button-primary" type="button" onClick={() => openCreate()}>Nová šablona</button>}
      </div>

      {!canManage && <p className="read-only-note">Dotazníky můžete prohlížet. Úpravy a publikování spravuje správce klienta.</p>}

      <section className="questionnaire-mappings" aria-labelledby="questionnaire-mappings-heading">
        <div className="questionnaire-library-heading">
          <div><h2 id="questionnaire-mappings-heading">Výchozí dotazník podle typu promoce</h2><p>Platí při založení nové promoce; vlastní nastavení pracovního prostoru má přednost před sdíleným.</p></div>
        </div>
        <div className="questionnaire-mapping-list">
          {promotionTypes.map((promotionType) => {
            const mapping = mappings.find((item) => item.promotionType === promotionType);
            const choice = mappingChoices[promotionType] ?? "INHERIT";
            const effective = mapping ? mappingDescription(mapping) : "nenakonfigurováno";
            return <div className="questionnaire-mapping-row" key={promotionType}>
              <div className="questionnaire-mapping-current">
                <strong>{promotionTypeLabel(promotionType)}</strong>
                <span>{effective}</span>
              </div>
              <div className="questionnaire-mapping-control">
                {canManage ? <label>Vlastní nastavení
                  <select
                    value={choice}
                    disabled={mappingBusy !== null}
                    onChange={(event) => void saveMapping(promotionType, event.currentTarget.value)}
                  >
                    <option value="INHERIT">Dědit sdílené nastavení</option>
                    <option value="NONE">Bez dotazníku (explicitní)</option>
                    {mappingOptions.map((option) => <option key={option.versionId} value={`TEMPLATE:${option.versionId}`}>
                      {option.templateName} · v{option.versionNo} · {option.templateScope === "AGENCY" ? "sdílená" : "klientská"}
                    </option>)}
                  </select>
                </label> : <span className="questionnaire-mapping-readonly">Pouze pro čtení</span>}
                {mappingBusy === promotionType && <span className="questionnaire-field-hint" role="status">Ukládám…</span>}
                {mappingErrors[promotionType] && <span className="form-error" role="alert">{mappingErrors[promotionType]}</span>}
              </div>
            </div>;
          })}
        </div>
      </section>

      {createOpen && (
        <form className="questionnaire-create" onSubmit={createTemplate}>
          <div className="questionnaire-create-heading">
            <div><p className="eyebrow">{copySource ? "NOVÁ KLIENTSKÁ KOPIE" : "NOVÁ KLIENTSKÁ ŠABLONA"}</p><h3>{copySource ? copySource.templateName : "Prázdná šablona"}</h3></div>
            <button className="button button-secondary" type="button" onClick={() => setCreateOpen(false)}>Zavřít</button>
          </div>
          <div className="form-grid">
            <label>Název šablony<input required maxLength={200} value={createName} onChange={(event) => {
              const value = event.currentTarget.value;
              setCreateName(value);
              if (!keyTouched) setCreateKey(templateKeyFromName(value));
            }} /></label>
            <label>Klíč šablony<input required maxLength={100} pattern="[a-z0-9][a-z0-9-]*" value={createKey} onChange={(event) => {
              setCreateKey(event.currentTarget.value);
              setKeyTouched(true);
            }} /><span className="questionnaire-field-hint">Malá písmena, číslice a spojovníky.</span></label>
          </div>
          {createError && <p className="form-error" role="alert">{createError}</p>}
          <div className="questionnaire-form-actions">
            <button className="button button-primary" type="submit" disabled={createBusy}>{createBusy ? "Zakládám…" : "Vytvořit koncept"}</button>
            {copySource && <span className="muted">Vznikne samostatná upravitelná kopie; sdílená šablona zůstane beze změny.</span>}
          </div>
        </form>
      )}

      <div className="questionnaire-workspace">
        <aside className="questionnaire-sidebar" aria-label="Knihovna šablon">
          {listLoading ? <p className="muted" role="status">Načítám knihovnu…</p> : listError ? (
            <div className="questionnaire-inline-error" role="alert"><p>{listError}</p><button className="button button-secondary" type="button" onClick={reloadLibrary}>Zkusit znovu</button></div>
          ) : templates.length === 0 ? (
            <div className="empty-state"><h3>Knihovna je prázdná</h3><p>Zatím tu nejsou žádné sdílené ani klientské šablony.</p></div>
          ) : (
            <>
              <TemplateGroup
                heading="Sdílené šablony"
                templates={templates.filter((template) => template.scope === "AGENCY")}
                selectedVersionId={selectedVersionId}
                canManage={canManage}
                onSelectVersion={selectVersion}
                onCopy={startCopy}
                onCreateDraft={createNextDraft}
              />
              <TemplateGroup
                heading="Pracovní prostor"
                templates={templates.filter((template) => template.scope === "WORKSPACE")}
                selectedVersionId={selectedVersionId}
                canManage={canManage}
                onSelectVersion={selectVersion}
                onCopy={startCopy}
                onCreateDraft={createNextDraft}
              />
            </>
          )}
        </aside>

        <section className="questionnaire-detail" aria-label="Detail dotazníku">
          {versionLoading ? <p className="muted" role="status">Načítám verzi…</p> : versionError ? (
            <div className="questionnaire-inline-error" role="alert"><p>{versionError}</p><button className="button button-secondary" type="button" onClick={reloadSelectedVersion}>Načíst znovu</button></div>
          ) : selectedVersion?.id === selectedVersionId ? (
            <QuestionnaireEditor
              key={selectedVersion.id}
              version={selectedVersion}
              canManage={canManage && selectedVersion.scope === "WORKSPACE"}
              onPublished={() => setReloadCount((count) => count + 1)}
            />
          ) : (
            <div className="questionnaire-detail-empty"><p className="eyebrow">EDITOR A NÁHLED</p><h2>Vyberte verzi dotazníku</h2><p>Vyberte verzi v knihovně. Sdílené šablony jsou pouze pro čtení; kopii lze upravit v tomto pracovním prostoru.</p></div>
          )}
        </section>
      </div>
    </div>
  );
}

function TemplateGroup({
  heading,
  templates,
  selectedVersionId,
  canManage,
  onSelectVersion,
  onCopy,
  onCreateDraft,
}: {
  heading: string;
  templates: QuestionnaireTemplate[];
  selectedVersionId: string;
  canManage: boolean;
  onSelectVersion: (versionId: string) => void;
  onCopy: (template: QuestionnaireTemplate) => void;
  onCreateDraft: (template: QuestionnaireTemplate) => void;
}) {
  return (
    <section className="questionnaire-template-group">
      <h3>{heading}<span>{templates.length}</span></h3>
      {templates.length === 0 ? <p className="questionnaire-empty-group">Žádné šablony</p> : templates.map((template) => {
        const hasDraft = template.versions.some((version) => version.status === "DRAFT");
        const hasPublished = template.versions.some((version) => version.status === "PUBLISHED");
        return (
          <article className="questionnaire-template-row" key={template.id}>
            <div className="questionnaire-template-row-heading"><strong>{template.name}</strong><code>{template.key}</code></div>
            <div className="questionnaire-version-list">
              {template.versions.map((version) => (
                <button
                  className={`questionnaire-version-button${selectedVersionId === version.id ? " is-selected" : ""}`}
                  key={version.id}
                  type="button"
                  aria-pressed={selectedVersionId === version.id}
                  onClick={() => onSelectVersion(version.id)}
                >
                  <span>v{version.versionNo}</span><span className={`questionnaire-state questionnaire-state-${version.status.toLowerCase()}`}>{version.status === "DRAFT" ? "Koncept" : "Publikováno"}</span>
                </button>
              ))}
            </div>
            {canManage && <div className="questionnaire-template-actions">
              {template.scope === "AGENCY" && hasPublished && <button className="text-button" type="button" onClick={() => onCopy(template)}>Vytvořit kopii</button>}
              {template.scope === "WORKSPACE" && !hasDraft && <button className="text-button" type="button" onClick={() => onCreateDraft(template)}>Nová verze</button>}
            </div>}
          </article>
        );
      })}
    </section>
  );
}

function QuestionnaireEditor({
  version,
  canManage,
  onPublished,
}: {
  version: QuestionnaireVersionDetails;
  canManage: boolean;
  onPublished: () => void;
}) {
  const [definition, setDefinition] = useState<QuestionnaireDefinition>(version.definition);
  const [savedDefinition, setSavedDefinition] = useState<QuestionnaireDefinition>(version.definition);
  const [lockVersion, setLockVersion] = useState(version.lockVersion);
  const [answers, setAnswers] = useState<PreviewAnswers>({});
  const [published, setPublished] = useState(version.status === "PUBLISHED");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const parsed = questionnaireDefinitionSchema.safeParse(definition);
  const isDirty = JSON.stringify(definition) !== JSON.stringify(savedDefinition);
  const orderErrors = getQuestionOrderErrors(definition);
  const validationMessages = parsed.success
    ? orderErrors
    : [...parsed.error.issues.map((issue) => formatSchemaIssue(issue.path, issue.message)), ...orderErrors];
  const isValid = parsed.success && orderErrors.length === 0;
  const isDraft = version.status === "DRAFT" && !published;

  function updateQuestion(index: number, update: (question: Question) => Question) {
    setDefinition((current) => ({
      ...current,
      questions: current.questions.map((question, questionIndex) => questionIndex === index ? update(question) : question),
    }));
  }

  function addQuestion() {
    const question: Question = { id: crypto.randomUUID(), type: "text", label: "Nová otázka", required: false };
    setDefinition((current) => ({ ...current, questions: [...current.questions, question] }));
  }

  function removeQuestion(index: number) {
    const removedId = definition.questions[index]?.id;
    if (!removedId) return;
    const dependent = definition.questions.filter((question, questionIndex) => questionIndex !== index
      && question.condition && conditionReferences(question.condition, removedId));
    if (dependent.length > 0 && !window.confirm(`Na tuto otázku odkazuje ${dependent.length} podmíněných otázek. Jejich podmínky budou odebrány. Pokračovat?`)) return;
    setDefinition((current) => ({
      ...current,
      questions: current.questions.filter((_, questionIndex) => questionIndex !== index).map((question) => (
        question.condition && conditionReferences(question.condition, removedId)
          ? { ...question, condition: undefined }
          : question
      )),
    }));
  }

  function moveQuestion(index: number, offset: number) {
    const target = index + offset;
    if (target < 0 || target >= definition.questions.length) return;
    const questions = [...definition.questions];
    [questions[index], questions[target]] = [questions[target], questions[index]];
    const reorderedDefinition = { ...definition, questions };
    if (getQuestionOrderErrors(reorderedDefinition).length > 0) {
      setError("Pořadí nelze změnit, protože by podmínka odkazovala na následující otázku.");
      return;
    }
    setError("");
    setDefinition(reorderedDefinition);
  }

  async function saveDraft() {
    if (!canManage || !isDraft) return;
    setError("");
    setMessage("");
    if (!isValid) {
      setError("Opravte chyby schématu před uložením.");
      return;
    }
    setBusy(true);
    try {
      const result = await requestJson<{ version: { lockVersion: number } }>(`/api/v1/questionnaire-versions/${version.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: lockVersion, definition: parsed.data }),
      });
      setLockVersion(result.version.lockVersion);
      setDefinition(parsed.data);
      setSavedDefinition(parsed.data);
      setMessage("Koncept byl uložen.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Koncept se nepodařilo uložit.");
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft() {
    if (!canManage || !isDraft) return;
    setError("");
    setMessage("");
    if (!isValid) {
      setError("Opravte chyby schématu před publikováním.");
      return;
    }
    if (isDirty) {
      setError("Nejdřív uložte změny konceptu.");
      return;
    }
    if (!window.confirm(`Publikovat v${version.versionNo}? Publikovanou verzi už nebude možné upravit.`)) return;
    setBusy(true);
    try {
      await requestJson<{ version: unknown }>(`/api/v1/questionnaire-versions/${version.id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: lockVersion }),
      });
      setPublished(true);
      setMessage("Verze byla publikována a je nyní neměnná.");
      onPublished();
    } catch (publishError) {
      setError(publishError instanceof Error ? publishError.message : "Verzi se nepodařilo publikovat.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="questionnaire-editor">
      <div className="questionnaire-editor-heading">
        <div>
          <p className="eyebrow">{version.scope === "AGENCY" ? "SDÍLENÁ ŠABLONA" : "KLIENTSKÁ ŠABLONA"} · v{version.versionNo}</p>
          <h2>{version.templateName}</h2>
          <p className="questionnaire-template-key">{version.templateKey} · {isDraft ? "Koncept" : "Publikováno"}</p>
        </div>
        {canManage && isDraft && <div className="questionnaire-editor-actions">
          <button className="button button-secondary" type="button" onClick={saveDraft} disabled={busy || !isDirty}>{busy ? "Ukládám…" : "Uložit koncept"}</button>
          <button className="button button-primary" type="button" onClick={publishDraft} disabled={busy || isDirty}>{busy ? "Zpracovávám…" : "Publikovat"}</button>
        </div>}
      </div>
      {!canManage && <p className="questionnaire-readonly-banner">Tato verze je pouze pro čtení. Náhled je lokální a odpovědi se neukládají.</p>}
      {canManage && !isDraft && <p className="questionnaire-readonly-banner">Publikované verze jsou neměnné. Pro úpravu založte novou verzi šablony.</p>}
      {error && <p className="form-error questionnaire-editor-message" role="alert">{error}</p>}
      {message && <p className="questionnaire-success questionnaire-editor-message" role="status">{message}</p>}
      {validationMessages.length === 0 ? null : (
        <div className="questionnaire-schema-errors" role="alert">
          <strong>Definice obsahuje chyby</strong>
          <ul>{validationMessages.map((validationMessage, index) => <li key={`${validationMessage}-${index}`}>{validationMessage}</li>)}</ul>
        </div>
      )}

      <div className="questionnaire-editor-grid">
        <div className="questionnaire-editor-form">
          <label>Název dotazníku<input disabled={!canManage || !isDraft} maxLength={200} value={definition.title} onChange={(event) => setDefinition((current) => ({ ...current, title: event.currentTarget.value }))} /></label>
          <label>Popis<textarea disabled={!canManage || !isDraft} maxLength={2000} rows={3} value={definition.description ?? ""} onChange={(event) => setDefinition((current) => ({ ...current, description: event.currentTarget.value || undefined }))} /></label>
          <div className="questionnaire-questions-heading"><h3>Otázky <span>{definition.questions.length}</span></h3>{canManage && isDraft && <button className="button button-secondary" type="button" onClick={addQuestion}>Přidat otázku</button>}</div>
          {definition.questions.length === 0 ? <p className="questionnaire-empty-questions">Zatím bez otázek. Prázdná definice je platný koncept.</p> : (
            <ol className="questionnaire-edit-list">
              {definition.questions.map((question, index) => (
                <li className="questionnaire-edit-question" key={question.id}>
                  <div className="questionnaire-question-heading">
                    <span className="questionnaire-question-number">{String(index + 1).padStart(2, "0")}</span>
                    <label className="questionnaire-question-title">Popisek<input disabled={!canManage || !isDraft} maxLength={500} value={question.label} onChange={(event) => updateQuestion(index, (current) => ({ ...current, label: event.currentTarget.value }))} /></label>
                    {canManage && isDraft && <div className="questionnaire-reorder-actions">
                      <button className="icon-button" type="button" aria-label={`Posunout otázku ${index + 1} výše`} title="Posunout výše" disabled={index === 0} onClick={() => moveQuestion(index, -1)}>↑</button>
                      <button className="icon-button" type="button" aria-label={`Posunout otázku ${index + 1} níže`} title="Posunout níže" disabled={index === definition.questions.length - 1} onClick={() => moveQuestion(index, 1)}>↓</button>
                      <button className="icon-button icon-button-danger" type="button" aria-label={`Odebrat otázku ${index + 1}`} title="Odebrat otázku" onClick={() => removeQuestion(index)}>×</button>
                    </div>}
                  </div>
                  <div className="questionnaire-question-fields">
                    <label>Typ<select disabled={!canManage || !isDraft} value={question.type} onChange={(event) => {
                      const nextType = event.currentTarget.value as QuestionType;
                      const warning = questionTypeChangeWarning(question, nextType);
                      if (warning && !window.confirm(warning)) return;
                      updateQuestion(index, (current) => changeQuestionType(current, nextType, true, crypto.randomUUID()));
                    }}>
                      {questionTypes.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
                    </select></label>
                    <label className="questionnaire-help-label">Nápověda<input disabled={!canManage || !isDraft} maxLength={2000} value={question.helpText ?? ""} onChange={(event) => updateQuestion(index, (current) => ({ ...current, helpText: event.currentTarget.value || undefined }))} /></label>
                    <label className="questionnaire-required-label"><input type="checkbox" disabled={!canManage || !isDraft} checked={question.required} onChange={(event) => updateQuestion(index, (current) => ({ ...current, required: event.currentTarget.checked }))} /> Povinná</label>
                  </div>
                  {isNumericQuestion(question) && <div className="questionnaire-numeric-fields">
                    <label>Jednotka<input disabled={!canManage || !isDraft} maxLength={50} value={question.unit ?? ""} onChange={(event) => updateQuestion(index, (current) => ({ ...current, unit: event.currentTarget.value || undefined }))} /></label>
                    <label>Minimum<input disabled={!canManage || !isDraft} type="number" step={question.type === "decimal" ? "any" : "1"} value={question.min ?? ""} onChange={(event) => updateQuestion(index, (current) => ({ ...current, min: event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value) }))} /></label>
                    <label>Maximum<input disabled={!canManage || !isDraft} type="number" step={question.type === "decimal" ? "any" : "1"} value={question.max ?? ""} onChange={(event) => updateQuestion(index, (current) => ({ ...current, max: event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value) }))} /></label>
                  </div>}
                  {isChoiceQuestion(question.type) && <OptionEditor question={question} disabled={!canManage || !isDraft} onChange={(options) => updateQuestion(index, (current) => ({ ...current, options }))} />}
                  <ConditionEditor
                    question={question}
                    precedingQuestions={definition.questions.slice(0, index)}
                    disabled={!canManage || !isDraft}
                    onChange={(condition) => updateQuestion(index, (current) => ({ ...current, condition }))}
                  />
                  <p className="questionnaire-question-id">ID {question.id}</p>
                </li>
              ))}
            </ol>
          )}
        </div>

        <QuestionnairePreview definition={definition} answers={answers} onAnswer={(questionId, answer) => setAnswers((current) => ({ ...current, [questionId]: answer }))} />
      </div>
    </div>
  );
}

function OptionEditor({ question, disabled, onChange }: { question: Question; disabled: boolean; onChange: (options: NonNullable<Question["options"]>) => void }) {
  const options = question.options ?? [];
  return (
    <fieldset className="questionnaire-options-editor">
      <legend>Možnosti odpovědi</legend>
      {options.map((option, index) => <div className="questionnaire-option-row" key={option.id}>
        <label>Možnost {index + 1}<input disabled={disabled} maxLength={200} value={option.label} onChange={(event) => onChange(options.map((item) => item.id === option.id ? { ...item, label: event.currentTarget.value } : item))} /></label>
        {!disabled && <button className="text-button text-button-danger" type="button" onClick={() => onChange(options.filter((item) => item.id !== option.id))}>Odebrat</button>}
      </div>)}
      {!disabled && <button className="text-button" type="button" onClick={() => onChange([...options, { id: crypto.randomUUID(), label: `Možnost ${options.length + 1}` }])}>Přidat možnost</button>}
    </fieldset>
  );
}

function ConditionEditor({ question, precedingQuestions, disabled, onChange }: {
  question: Question;
  precedingQuestions: Question[];
  disabled: boolean;
  onChange: (condition: QuestionnaireCondition | undefined) => void;
}) {
  const condition = question.condition;
  const compound = condition && "conditions" in condition ? condition : null;
  const flatGroup = compound?.conditions.every((child) => !("conditions" in child)) ? compound : null;
  const simpleCondition = condition && !("conditions" in condition) ? condition : null;
  const canCreateGroup = createConditionGroup("and", precedingQuestions) !== null;
  const canAddGroupLeaf = createGroupLeaf(precedingQuestions) !== null;

  function setMode(value: string) {
    if (value === "none") { onChange(undefined); return; }
    if (value === "and" || value === "or") {
      if (flatGroup) { onChange({ ...flatGroup, op: value }); return; }
      const group = createConditionGroup(value, precedingQuestions);
      if (group) onChange(group);
      return;
    }
    if (value === "complex") return;
    const op = value as SimpleCondition["op"];
    const source = compatibleSources(precedingQuestions, op)[0];
    onChange(source ? makeSimpleCondition(source, op) : undefined);
  }

  function updateGroupCondition(index: number, nextCondition: SimpleCondition) {
    if (!flatGroup) return;
    onChange({
      ...flatGroup,
      conditions: flatGroup.conditions.map((child, childIndex) => childIndex === index ? nextCondition : child),
    });
  }

  function addGroupCondition() {
    if (!flatGroup || flatGroup.conditions.length >= 20) return;
    const leaf = createGroupLeaf(precedingQuestions);
    if (!leaf) return;
    onChange({ ...flatGroup, conditions: [...flatGroup.conditions, leaf] });
  }

  return (
    <div className="questionnaire-condition-editor">
      <label>Zobrazení otázky
        <select disabled={disabled} value={condition ? (compound ? (flatGroup ? flatGroup.op : "complex") : simpleCondition!.op) : "none"} onChange={(event) => {
          setMode(event.currentTarget.value);
        }}>
          <option value="none">Vždy zobrazit</option>
          {compound && <option value="complex">Složitá podmínka (zachována)</option>}
          <option value="and" disabled={!canCreateGroup}>Všechny podmínky (AND)</option>
          <option value="or" disabled={!canCreateGroup}>Alespoň jedna podmínka (OR)</option>
          <option value="equals">Pokud odpověď je</option>
          <option value="notEquals">Pokud odpověď není</option>
          <option value="includes">Pokud obsahuje možnost</option>
          <option value="isEmpty">Pokud je prázdná</option>
        </select>
      </label>
      {flatGroup ? <fieldset className="questionnaire-condition-group">
        <legend>Složená podmínka</legend>
        <p className="questionnaire-field-hint">{flatGroup.op === "and" ? "Platí všechny podmínky." : "Platí alespoň jedna podmínka."}</p>
        {flatGroup.conditions.map((child, index) => <div className="questionnaire-condition-group-row" key={index}>
          <span className="questionnaire-field-hint">Podmínka {index + 1}</span>
          <SimpleConditionEditor
            condition={child as SimpleCondition}
            precedingQuestions={precedingQuestions}
            disabled={disabled}
            onChange={(nextCondition) => updateGroupCondition(index, nextCondition)}
          />
          {!disabled && flatGroup.conditions.length > 2 && <button className="text-button text-button-danger" type="button" onClick={() => onChange({
            ...flatGroup,
            conditions: flatGroup.conditions.filter((_, childIndex) => childIndex !== index),
          })}>Odebrat podmínku</button>}
        </div>)}
        {!disabled && <button className="text-button" type="button" disabled={flatGroup.conditions.length >= 20 || !canAddGroupLeaf} onClick={addGroupCondition}>Přidat podmínku</button>}
      </fieldset> : compound ? (
        <p className="questionnaire-field-hint">Tato vnořená skupina je zachována beze změny. Lze ji odebrat nebo nahradit podporovanou jednoduchou podmínkou či skupinou.</p>
      ) : simpleCondition && <SimpleConditionEditor
        condition={simpleCondition}
        precedingQuestions={precedingQuestions}
        disabled={disabled}
        onChange={onChange}
      />}
    </div>
  );
}

function SimpleConditionEditor({ condition, precedingQuestions, disabled, onChange }: {
  condition: SimpleCondition;
  precedingQuestions: Question[];
  disabled: boolean;
  onChange: (condition: SimpleCondition) => void;
}) {
  const allowedSources = compatibleSources(precedingQuestions, condition.op);
  const currentSource = precedingQuestions.find((item) => item.id === condition.questionId);
  const sourceId = currentSource && allowedSources.some((item) => item.id === currentSource.id) ? currentSource.id : "";
  return <div className="questionnaire-condition-fields">
    <label>Operátor<select disabled={disabled} value={condition.op} onChange={(event) => {
      const op = event.currentTarget.value as SimpleCondition["op"];
      const source = compatibleSources(precedingQuestions, op)[0];
      if (source) onChange(makeSimpleCondition(source, op));
    }}>
      <option value="equals">Je rovno</option><option value="notEquals">Není rovno</option>
      <option value="includes">Obsahuje možnost</option><option value="isEmpty">Je prázdná</option>
    </select></label>
    <label>Z předchozí otázky<select disabled={disabled} value={sourceId} onChange={(event) => {
      const source = allowedSources.find((item) => item.id === event.currentTarget.value);
      if (source) onChange(makeSimpleCondition(source, condition.op));
    }}>
      <option value="">Vyberte otázku</option>
      {allowedSources.map((source) => <option key={source.id} value={source.id}>{source.label}</option>)}
    </select></label>
    {sourceId && condition.op !== "isEmpty" && <ConditionValueEditor
      condition={condition}
      source={currentSource!}
      disabled={disabled}
      onChange={onChange}
    />}
    {allowedSources.length === 0 && <span className="questionnaire-field-hint">Nejdříve přidejte kompatibilní otázku.</span>}
  </div>;
}

function ConditionValueEditor({ condition, source, disabled, onChange }: {
  condition: SimpleCondition;
  source: Question;
  disabled: boolean;
  onChange: (condition: SimpleCondition) => void;
}) {
  if (condition.op === "includes") {
    return <label>Možnost<select disabled={disabled} value={condition.optionId} onChange={(event) => onChange({ ...condition, optionId: event.currentTarget.value })}>
      {(source.options ?? []).map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select></label>;
  }
  if (condition.op === "isEmpty") return null;
  const value = condition.value;
  if (isChoiceQuestion(source.type)) {
    return <label>Hodnota<select disabled={disabled} value={typeof value === "string" ? value : ""} onChange={(event) => onChange({ ...condition, value: event.currentTarget.value })}>
      {(source.options ?? []).map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select></label>;
  }
  if (source.type === "yesNo" || source.type === "checkbox") {
    return <label>Hodnota<select disabled={disabled} value={String(value)} onChange={(event) => onChange({ ...condition, value: event.currentTarget.value === "true" })}>
      <option value="true">Ano</option><option value="false">Ne</option>
    </select></label>;
  }
  if (source.type === "number" || source.type === "decimal") {
    return <label>Hodnota<input disabled={disabled} type="number" step={source.type === "decimal" ? "any" : "1"} value={typeof value === "number" ? value : ""} onChange={(event) => onChange({ ...condition, value: event.currentTarget.value === "" ? 0 : Number(event.currentTarget.value) })} /></label>;
  }
  return <label>Hodnota<input disabled={disabled} value={typeof value === "string" ? value : ""} onChange={(event) => onChange({ ...condition, value: event.currentTarget.value })} /></label>;
}

function QuestionnairePreview({ definition, answers, onAnswer }: {
  definition: QuestionnaireDefinition;
  answers: PreviewAnswers;
  onAnswer: (questionId: string, answer: PreviewAnswer) => void;
}) {
  const state = getQuestionnairePreviewState(definition, answers);
  const missing = new Set(state.unansweredRequiredQuestionIds);
  return (
    <aside className="questionnaire-preview" aria-label="Interaktivní náhled dotazníku">
      <div className="questionnaire-preview-heading"><div><p className="eyebrow">LOKÁLNÍ NÁHLED</p><h3>{definition.title || "Nový dotazník"}</h3></div><span>{state.visibleQuestionIds.length} viditelných</span></div>
      {definition.description && <p className="questionnaire-preview-description">{definition.description}</p>}
      <p className="questionnaire-preview-note">Odpovědi zůstávají pouze v tomto náhledu a nikam se neposílají.</p>
      {state.visibleQuestionIds.length === 0 ? <p className="questionnaire-preview-empty">Dotazník zatím nemá otázky.</p> : (
        <div className="questionnaire-preview-questions">
          {definition.questions.filter((question) => state.visibleQuestionIds.includes(question.id)).map((question) => (
            <PreviewQuestion
              key={question.id}
              question={question}
              answer={answers[question.id]}
              missing={missing.has(question.id)}
              onAnswer={(answer) => onAnswer(question.id, answer)}
            />
          ))}
        </div>
      )}
      <div className={`questionnaire-preview-required${missing.size ? " has-missing" : ""}`} role="status" aria-live="polite">
        {missing.size === 0 ? "Všechny viditelné povinné otázky jsou zodpovězené." : `Nezodpovězené povinné otázky: ${missing.size}`}
      </div>
    </aside>
  );
}

function getMappingChoice(mapping: EffectiveQuestionnaireMapping): string {
  if (mapping.source !== "WORKSPACE") return "INHERIT";
  if (mapping.mode === "NONE") return "NONE";
  return mapping.templateVersionId ? `TEMPLATE:${mapping.templateVersionId}` : "INHERIT";
}

function mappingDescription(mapping: EffectiveQuestionnaireMapping): string {
  if (!mapping.configured) return "nenakonfigurováno";
  const source = mapping.source === "WORKSPACE"
    ? "Vlastní nastavení"
    : mapping.source === "AGENCY" ? "Sdílené výchozí" : "Nenakonfigurováno";
  const value = mapping.mode === "NONE"
    ? "bez dotazníku (explicitně)"
    : `${mapping.templateName ?? "Dotazník"} · v${mapping.versionNo}`;
  return `${source} · ${value}`;
}

function promotionTypeLabel(promotionType: (typeof promotionTypes)[number]): string {
  switch (promotionType) {
    case "Letakova akce": return "Letáková akce";
    case "Ukol": return "Úkol";
    case "Info o letaku": return "Info o letáku";
    case "Ticha promocni akce": return "Tichá promoce";
    default: return promotionType;
  }
}

function PreviewQuestion({ question, answer, missing, onAnswer }: {
  question: Question;
  answer: PreviewAnswer;
  missing: boolean;
  onAnswer: (answer: PreviewAnswer) => void;
}) {
  const inputId = `preview-${question.id}`;
  const choices = question.options ?? [];
  let control: React.ReactNode;
  let outOfBounds = false;
  if (question.type === "yesNo") {
    control = <select id={inputId} value={typeof answer === "boolean" ? String(answer) : ""} onChange={(event) => onAnswer(event.currentTarget.value === "" ? undefined : event.currentTarget.value === "true")}>
      <option value="">Nevyplněno</option><option value="true">Ano</option><option value="false">Ne</option>
    </select>;
  } else if (question.type === "number" || question.type === "decimal") {
    outOfBounds = isPreviewAnswerOutOfBounds(question, answer);
    control = <div className="questionnaire-preview-number">
      <input
        id={inputId}
        type="number"
        step={question.type === "decimal" ? "any" : "1"}
        min={question.min}
        max={question.max}
        aria-invalid={outOfBounds || undefined}
        aria-describedby={outOfBounds ? `${inputId}-bounds-error` : undefined}
        className={outOfBounds ? "is-out-of-bounds" : undefined}
        value={typeof answer === "number" ? answer : ""}
        onChange={(event) => onAnswer(event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value))}
      />
      {question.unit && <span className="questionnaire-preview-unit">{question.unit}</span>}
    </div>;
  } else if (question.type === "singleChoice") {
    control = <fieldset className="questionnaire-preview-choice" aria-label={question.label}><legend className="visually-hidden">{question.label}</legend>{choices.map((option) => <label key={option.id}><input type="radio" name={inputId} checked={answer === option.id} onChange={() => onAnswer(option.id)} />{option.label}</label>)}</fieldset>;
  } else if (question.type === "multiChoice") {
    const selected = Array.isArray(answer) ? answer : [];
    control = <fieldset className="questionnaire-preview-choice" aria-label={question.label}><legend className="visually-hidden">{question.label}</legend>{choices.map((option) => <label key={option.id}><input type="checkbox" checked={selected.includes(option.id)} onChange={(event) => onAnswer(event.currentTarget.checked ? [...selected, option.id] : selected.filter((id) => id !== option.id))} />{option.label}</label>)}</fieldset>;
  } else if (question.type === "text") {
    control = <textarea id={inputId} rows={2} value={typeof answer === "string" ? answer : ""} onChange={(event) => onAnswer(event.currentTarget.value)} />;
  } else if (question.type === "checkbox") {
    control = <label className="questionnaire-preview-binary"><input id={inputId} type="checkbox" checked={answer === true} onChange={(event) => onAnswer(event.currentTarget.checked)} />Zaškrtnuto</label>;
  } else {
    control = <div className="questionnaire-photo-placeholder"><span>{answer === true ? "Simulované foto přiloženo" : "Foto lze pouze simulovat"}</span><button className="text-button" type="button" onClick={() => onAnswer(answer === true ? undefined : true)}>{answer === true ? "Odebrat" : "Simulovat přiložení"}</button></div>;
  }
  return (
    <div className={`questionnaire-preview-question${missing ? " is-missing" : ""}${outOfBounds ? " is-out-of-bounds" : ""}`}>
      {question.type === "singleChoice" || question.type === "multiChoice" || question.type === "photo" ? (
        <p className="questionnaire-preview-label">{question.label}{question.required && <span aria-label="povinné"> *</span>}</p>
      ) : <label className="questionnaire-preview-label" htmlFor={inputId}>{question.label}{question.required && <span aria-label="povinné"> *</span>}</label>}
      {question.helpText && <p className="questionnaire-preview-help">{question.helpText}</p>}
      {control}
      {outOfBounds && <span id={`${inputId}-bounds-error`} className="questionnaire-number-bound-error" role="alert">
        Povolená hodnota{question.min !== undefined ? `: nejméně ${question.min}` : ""}{question.min !== undefined && question.max !== undefined ? " a" : ""}{question.max !== undefined ? ` nejvýše ${question.max}` : ""}{question.unit ? ` ${question.unit}` : ""}.
      </span>}
      {answer !== undefined && <button className="text-button questionnaire-clear-answer" type="button" onClick={() => onAnswer(undefined)}>Odebrat odpověď</button>}
      {missing && <span className="questionnaire-required-error">Vyžadována odpověď</span>}
    </div>
  );
}

function isChoiceQuestion(type: QuestionType): type is "singleChoice" | "multiChoice" {
  return type === "singleChoice" || type === "multiChoice";
}

function isNumericQuestion(question: Question): question is Question & { type: "number" | "decimal" } {
  return question.type === "number" || question.type === "decimal";
}

function conditionReferences(condition: QuestionnaireCondition, questionId: string): boolean {
  if ("conditions" in condition) return condition.conditions.some((child) => conditionReferences(child, questionId));
  return condition.questionId === questionId;
}

function getQuestionOrderErrors(definition: QuestionnaireDefinition): string[] {
  const positions = new Map(definition.questions.map((question, index) => [question.id, index]));
  return definition.questions.flatMap((question, index) => question.condition
    && !conditionReferencesOnlyEarlier(question.condition, index, positions)
    ? [`Otázka ${index + 1}: podmínka musí odkazovat pouze na předchozí otázky.`]
    : []);
}

function conditionReferencesOnlyEarlier(
  condition: QuestionnaireCondition,
  questionIndex: number,
  positions: Map<string, number>,
): boolean {
  if ("conditions" in condition) {
    return condition.conditions.every((child) => conditionReferencesOnlyEarlier(child, questionIndex, positions));
  }
  const referencedIndex = positions.get(condition.questionId);
  return referencedIndex !== undefined && referencedIndex < questionIndex;
}

function formatSchemaIssue(path: PropertyKey[], message: string): string {
  const questionIndex = path.findIndex((part) => part === "questions");
  const questionNumber = questionIndex >= 0 && typeof path[questionIndex + 1] === "number" ? `Otázka ${Number(path[questionIndex + 1]) + 1}: ` : "";
  return `${questionNumber}${message}`;
}