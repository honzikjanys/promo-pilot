"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { selectPromotionPanelRevision } from "@/lib/promotion-form-state";
import type { PromotionInput } from "@/lib/promotion-service";
import type {
  EffectiveQuestionnaireMapping,
  PublishedQuestionnaireOption,
} from "@/lib/questionnaire-service";

interface Props {
  workspaceId: string;
  storePanels: PromotionFormPanel[];
  questionnaireOptions: PublishedQuestionnaireOption[];
  questionnaireMappings: EffectiveQuestionnaireMapping[];
}

export interface PromotionFormPanel {
  revisionId: string;
  name: string;
  revisionNo: number;
  members: {
    storeCode: string;
    chainCode: string;
    name: string;
    isServiceable: boolean;
  }[];
}

export function PromotionForm({
  workspaceId,
  storePanels,
  questionnaireOptions,
  questionnaireMappings,
}: Props) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [promotionType, setPromotionType] = useState<PromotionInput["type"]>("CDU");
  const [questionnaireChoice, setQuestionnaireChoice] = useState("AUTO");
  const [panelSelection, setPanelSelection] = useState({
    panelRevisionId: "",
    acknowledgeUnserviceable: false,
  });
  const { panelRevisionId, acknowledgeUnserviceable } = panelSelection;
  const selectedPanel = storePanels.find((panel) => panel.revisionId === panelRevisionId);
  const effectiveMapping = questionnaireMappings.find((mapping) => mapping.promotionType === promotionType);
  const selectedQuestionnaire = questionnaireChoice.startsWith("TEMPLATE:")
    ? questionnaireOptions.find((option) => option.versionId === questionnaireChoice.slice("TEMPLATE:".length))
    : undefined;
  const effectiveDefaultLabel = !effectiveMapping?.configured
    ? "není nastavený"
    : effectiveMapping.mode === "NONE"
      ? "bez dotazníku"
      : `${effectiveMapping.templateName} · verze ${effectiveMapping.versionNo}`;
  const effectiveDefaultSource = effectiveMapping?.source === "WORKSPACE"
    ? "přednostní klientský override"
    : effectiveMapping?.source === "AGENCY" ? "globální nastavení agentury" : null;
  const unserviceableCount = selectedPanel?.members.filter((member) => !member.isServiceable).length ?? 0;
  const serviceableCount = (selectedPanel?.members.length ?? 0) - unserviceableCount;

  function questionnaireSubmission() {
    if (questionnaireChoice === "AUTO") return { mode: "AUTO" };
    if (questionnaireChoice === "NONE") return { mode: "NONE" };
    return { mode: "TEMPLATE", templateVersionId: questionnaireChoice.slice("TEMPLATE:".length) };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const formData = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/v1/promotions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          code: formData.get("code"),
          title: formData.get("title"),
          productName: formData.get("productName"),
          type: formData.get("type"),
          startDate: formData.get("startDate"),
          endDate: formData.get("endDate"),
          panelRevisionId: formData.get("panelRevisionId") || undefined,
          acknowledgeUnserviceable,
          questionnaire: questionnaireSubmission(),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error?.message ?? "Koncept se nepodařilo uložit.");
        return;
      }
      router.push(`/promotions/${result.promotion.id}`);
      router.refresh();
    } catch {
      setError("Spojení se přerušilo. Zkontrolujte připojení a zkuste to znovu.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="promotion-form" onSubmit={submit}>
      <div className="form-grid">
        <label>Kód akce<input name="code" maxLength={80} required /></label>
        <label>Název akce<input name="title" maxLength={200} required /></label>
        <label className="form-wide">Produkt / skupina
          <input name="productName" maxLength={300} required />
        </label>
        <label>Typ akce
          <select
            name="type"
            value={promotionType}
            onChange={(event) => setPromotionType(event.currentTarget.value as PromotionInput["type"])}
          >
            <option value="CDU">CDU</option>
            <option value="Letakova akce">Letáková akce</option>
            <option value="Ukol">Úkol</option>
            <option value="Info o letaku">Info o letáku</option>
            <option value="Ticha promocni akce">Tichá promoční akce</option>
          </select>
        </label>
        <label className="form-wide">Dotazník
          <select value={questionnaireChoice} onChange={(event) => setQuestionnaireChoice(event.currentTarget.value)}>
            <option value="AUTO">Použít výchozí</option>
            <option value="NONE">Bez dotazníku</option>
            {questionnaireOptions.map((option) => (
              <option key={option.versionId} value={`TEMPLATE:${option.versionId}`}>
                {option.templateName} · v{option.versionNo} ({option.templateScope === "AGENCY" ? "agentura" : "klient"})
              </option>
            ))}
          </select>
        </label>
        <div className="form-wide questionnaire-choice-summary" aria-live="polite">
          <p>
            Efektivní výchozí volba pro typ {promotionType}: {effectiveDefaultLabel}
            {effectiveDefaultSource && ` (${effectiveDefaultSource})`}.
          </p>
          {questionnaireChoice === "AUTO" && !effectiveMapping?.configured && (
            <p className="questionnaire-warning" role="status">
              Akce zůstane jako nenakonfigurovaná; nejde o volbu „bez dotazníku“.
              {promotionType === "Ticha promocni akce" && " Tichá promoce nemá bez konfigurace automaticky žádný předpokládaný význam."}
            </p>
          )}
          {questionnaireChoice === "NONE" && <p>Pro tuto akci je zvoleno bez dotazníku.</p>}
          {questionnaireChoice.startsWith("TEMPLATE:") && (selectedQuestionnaire ? (
            <p>Ruční výběr: {selectedQuestionnaire.templateName} · verze {selectedQuestionnaire.versionNo} · {selectedQuestionnaire.definition.questions.length} otázek.</p>
          ) : (
            <p className="questionnaire-warning" role="status">Vybraná verze již není dostupná. Zvolte jiný dotazník nebo výchozí nastavení.</p>
          ))}
        </div>
        <label>Datum od<input name="startDate" type="date" required /></label>
        <label>Datum do<input name="endDate" type="date" required /></label>
        <label className="form-wide">Panel prodejen
          <select
            name="panelRevisionId"
            value={panelRevisionId}
            onChange={(event) => {
              const selectedRevisionId = event.currentTarget.value;
              setPanelSelection((current) =>
                selectPromotionPanelRevision(current, selectedRevisionId));
            }}
          >
            <option value="">Bez panelu</option>
            {storePanels.map((panel) => (
              <option key={panel.revisionId} value={panel.revisionId}>
                {panel.name} · revize {panel.revisionNo}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="promotion-panel-summary" aria-live="polite">
        {selectedPanel ? (
          <p>{selectedPanel.members.length} prodejen · {serviceableCount} servisovatelných · {unserviceableCount} neservisovatelných</p>
        ) : <p>Bez panelu · 0 prodejen</p>}
        {unserviceableCount > 0 && (
          <label className="panel-acknowledgment">
            <input
              name="acknowledgeUnserviceable"
              type="checkbox"
              checked={acknowledgeUnserviceable}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setPanelSelection((current) => ({ ...current, acknowledgeUnserviceable: checked }));
              }}
              required
            />
            Potvrzuji zahrnutí {unserviceableCount} neservisovatelných prodejen.
          </label>
        )}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button button-primary" disabled={pending} type="submit">
        {pending ? "Ukládám…" : "Uložit koncept"}
      </button>
    </form>
  );
}