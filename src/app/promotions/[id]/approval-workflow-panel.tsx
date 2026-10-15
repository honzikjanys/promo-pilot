"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type {
  ApprovalPolicyContext,
  ApprovalRequestSummary,
} from "@/lib/approval-service";

type PromotionType = "CDU" | "Letakova akce" | "Ukol" | "Info o letaku" | "Ticha promocni akce";
type WorkspaceRole = "client_admin" | "requester" | "reader" | "approver";
type PolicyStep = { decisionMode: "ANY" | "ALL"; approverUserIds: string[] };

const promotionTypeLabels: Record<PromotionType, string> = {
  CDU: "CDU",
  "Letakova akce": "Letáková akce",
  Ukol: "Úkol",
  "Info o letaku": "Info o letáku",
  "Ticha promocni akce": "Tichá promoční akce",
};

const statusLabels: Record<ApprovalRequestSummary["status"], string> = {
  IN_APPROVAL: "Čeká na klientské schválení",
  APPROVED: "Schváleno klientem",
  RETURNED: "Vráceno k doplnění",
  REJECTED: "Zamítnuto",
};

interface Props {
  promotionId: string;
  workspaceId: string;
  promotionType: PromotionType;
  revisionId: string;
  revisionNo: number;
  workspaceRole: WorkspaceRole;
  initialApproval: ApprovalRequestSummary | null;
  initialPolicy: ApprovalPolicyContext;
}

export function ApprovalWorkflowPanel({
  promotionId,
  workspaceId,
  promotionType,
  revisionId,
  revisionNo,
  workspaceRole,
  initialApproval,
  initialPolicy,
}: Props) {
  const router = useRouter();
  const [approval, setApproval] = useState(initialApproval);
  const [policyContext, setPolicyContext] = useState(initialPolicy);
  const [policyType, setPolicyType] = useState(promotionType);
  const [policyChainIds, setPolicyChainIds] = useState(initialPolicy.policy?.chainIds ?? []);
  const [policySteps, setPolicySteps] = useState<PolicyStep[]>(toPolicySteps(initialPolicy));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [actionError, setActionError] = useState("");
  const [policyError, setPolicyError] = useState("");
  const [policySaved, setPolicySaved] = useState("");
  const hasCurrentRequest = approval?.revisionId === revisionId;
  const canSubmit = workspaceRole === "requester" || workspaceRole === "client_admin";

  async function refreshApproval() {
    const response = await fetch(`/api/v1/promotions/${promotionId}/approval`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message ?? "Stav schválení se nepodařilo načíst.");
    setApproval(result.approval);
    router.refresh();
  }

  async function submitForApproval() {
    setBusy(true);
    setActionError("");
    try {
      const response = await fetch(`/api/v1/promotions/${promotionId}/approval/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevisionNo: revisionNo }),
      });
      const result = await response.json();
      if (!response.ok) {
        setActionError(result.error?.message ?? "Akci se nepodařilo odeslat.");
        return;
      }
      await refreshApproval();
    } catch {
      setActionError("Spojení se přerušilo. Zkuste akci znovu.");
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "APPROVE" | "RETURN" | "REJECT") {
    if (decision !== "APPROVE" && !reason.trim()) {
      setActionError("Pro vrácení nebo zamítnutí vyplňte důvod.");
      return;
    }
    if (!approval) return;
    setBusy(true);
    setActionError("");
    try {
      const response = await fetch(`/api/v1/approval-requests/${approval.id}/decisions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: approval.version,
          decision,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setActionError(result.error?.message ?? "Rozhodnutí se nepodařilo uložit.");
        return;
      }
      setReason("");
      await refreshApproval();
    } catch {
      setActionError("Spojení se přerušilo. Obnovte stav a zkuste akci znovu.");
    } finally {
      setBusy(false);
    }
  }

  async function loadPolicy(type: PromotionType) {
    setPolicyType(type);
    setPolicyLoading(true);
    setPolicyError("");
    setPolicySaved("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/approval-policies?type=${encodeURIComponent(type)}`,
        { cache: "no-store" },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? "Pravidlo se nepodařilo načíst.");
      setPolicyContext(result);
      setPolicyChainIds(result.policy?.chainIds ?? []);
      setPolicySteps(toPolicySteps(result));
    } catch (error) {
      setPolicyError(error instanceof Error ? error.message : "Pravidlo se nepodařilo načíst.");
    } finally {
      setPolicyLoading(false);
    }
  }

  async function savePolicy(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setPolicyError("");
    setPolicySaved("");
    try {
      const response = await fetch(`/api/v1/workspaces/${workspaceId}/approval-policies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ promotionType: policyType, chainIds: policyChainIds, steps: policySteps }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? "Pravidlo se nepodařilo uložit.");
      setPolicyContext((current) => ({ ...current, policy: result.policy }));
      setPolicySaved(`Uložena verze ${result.policy.versionNo}. Nové žádosti použijí tuto trasu.`);
    } catch (error) {
      setPolicyError(error instanceof Error ? error.message : "Pravidlo se nepodařilo uložit.");
    } finally {
      setBusy(false);
    }
  }

  function updateStep(index: number, update: Partial<PolicyStep>) {
    setPolicySteps((current) => current.map((step, stepIndex) =>
      stepIndex === index ? { ...step, ...update } : step));
  }

  return (
    <section className="approval-workflow" aria-labelledby="approval-heading">
      <div className="section-heading">
        <p className="eyebrow">KLIENTSKÉ SCHVÁLENÍ</p>
        <h2 id="approval-heading">Schvalovací trasa</h2>
        <p>Pravidlo se vybírá podle pracovního prostoru a typu akce; odeslání je povoleno jen tehdy, když jeho výslovný rozsah pokrývá všechny řetězce revize. Uvedené řetězce sdílejí stejnou trasu a každý přiřazený schvalovatel může rozhodovat za celou trasu. Individuální řetězcový scope, divize ani finanční částka nejsou v datech k dispozici.</p>
      </div>

      {approval && (
        <div className="approval-request" aria-live="polite">
          <div className="approval-request-heading">
            <div>
              <strong>{statusLabels[approval.status]}</strong>
              <p>Revize {approval.revisionNo} · pravidlo v{approval.policyVersionNo} · odeslal {approval.requestedByName}</p>
            </div>
            <span className={`status ${approval.status === "APPROVED" ? "status-approved" : approval.status === "IN_APPROVAL" ? "status-pending" : "status-draft"}`}>
              {approval.status === "APPROVED" ? "Klient" : approval.status === "IN_APPROVAL" ? `Krok ${approval.currentStep}` : statusLabels[approval.status]}
            </span>
          </div>
          <p className="approval-limitation">
            Zmrazený rozsah řetězců: {approval.chainScope.map((chain) => `${chain.code} · ${chain.name}`).join(", ")}.
            Všechny uvedené řetězce sdílejí tuto trasu. Každý přiřazený schvalovatel může rozhodovat za celou trasu; individuální omezení podle řetězce, divize ani částky systém nemodeluje.
          </p>
          {approval.status === "APPROVED" && (
            <p className="approval-limitation">Schválení klientem nepotvrzuje přijetí agenturou ani způsobilost k exportu.</p>
          )}
          <ol className="approval-route">
            {approval.steps.map((step) => (
              <li key={step.stepNo} className={step.stepNo === approval.currentStep && approval.status === "IN_APPROVAL" ? "approval-route-current" : ""}>
                <div className="approval-route-heading">
                  <strong>Krok {step.stepNo}</strong>
                  <span>{step.decisionMode === "ANY" ? "Stačí jeden" : "Vyžaduje všechny"}</span>
                </div>
                <p className="approval-approvers">{step.approvers.map((approver) => approver.displayName).join(", ")}</p>
                {step.decisions.map((decision) => (
                  <p className="approval-decision" key={`${decision.actorId}-${String(decision.createdAt)}`}>
                    {decision.actorName}: {decisionLabel(decision.decision)}
                    {decision.reason && <> · {decision.reason}</>}
                  </p>
                ))}
              </li>
            ))}
          </ol>
          {approval.canDecide && hasCurrentRequest && (
            <div className="approval-actions">
              <label>Důvod vrácení nebo zamítnutí
                <textarea value={reason} maxLength={2000} onChange={(event) => setReason(event.currentTarget.value)} rows={3} />
              </label>
              <div className="button-row">
                <button className="button button-primary" type="button" disabled={busy} onClick={() => decide("APPROVE")}>Schválit</button>
                <button className="button button-secondary" type="button" disabled={busy || !reason.trim()} onClick={() => decide("RETURN")}>Vrátit k doplnění</button>
                <button className="button button-danger" type="button" disabled={busy || !reason.trim()} onClick={() => decide("REJECT")}>Zamítnout</button>
              </div>
            </div>
          )}
          {!hasCurrentRequest && approval.status === "IN_APPROVAL" && (
            <p className="muted">Tento request se vztahuje k jiné revizi.</p>
          )}
        </div>
      )}

      {!hasCurrentRequest && canSubmit && (
        <div className="approval-submit">
          <p>{approval?.status === "RETURNED" || approval?.status === "REJECTED"
            ? "Aktuální revize může být odeslána jako nový požadavek."
            : "Odešlete aktuální revizi ke schválení podle platného pravidla."}</p>
          <button className="button button-primary" type="button" disabled={busy} onClick={submitForApproval}>
            {busy ? "Odesílám…" : "Odeslat ke schválení"}
          </button>
        </div>
      )}

      {actionError && <p className="form-error" role="alert">{actionError}</p>}

      {workspaceRole === "client_admin" && (
        <details className="approval-policy-manager" open={policyContext.policy === null}>
          <summary>Nastavení pravidla</summary>
          <form onSubmit={savePolicy} aria-busy={policyLoading}>
            {policyLoading && <p className="muted" role="status">Načítám pravidlo…</p>}
            <label>Typ akce
              <select value={policyType} onChange={(event) => void loadPolicy(event.currentTarget.value as PromotionType)}>
                {(Object.keys(promotionTypeLabels) as PromotionType[]).map((type) => (
                  <option key={type} value={type}>{promotionTypeLabels[type]}</option>
                ))}
              </select>
            </label>
            {policyContext.policy && policyContext.promotionType === policyType && (
              <p className="muted">
                Aktivní verze {policyContext.policy.versionNo}; scope: {policyContext.policy.chains.map((chain) => `${chain.code} · ${chain.name}`).join(", ")}.
                Změna vytvoří novou verzi a neovlivní již odeslané žádosti.
              </p>
            )}
            <fieldset className="approval-policy-chains">
              <legend>Rozsah řetězců</legend>
              <p className="muted">Vyberte explicitní scope. Všechny vybrané řetězce budou sdílet níže nastavenou schvalovací trasu; dělení ani částka ji nerozliší.</p>
              {policyContext.chainOptions.map((chain) => (
                <label key={chain.id}>
                  <input
                    type="checkbox"
                    checked={policyChainIds.includes(chain.id)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setPolicyChainIds((current) => checked
                        ? [...current, chain.id]
                        : current.filter((id) => id !== chain.id));
                    }}
                  />
                  {chain.code} · {chain.name}
                </label>
              ))}
              {!policyContext.chainOptions.length && <p className="muted">V pracovním prostoru zatím nejsou žádné řetězce.</p>}
            </fieldset>
            {policySteps.map((step, index) => (
              <fieldset className="approval-policy-step" key={index}>
                <legend>Krok {index + 1}</legend>
                <label>Rozhodnutí
                  <select value={step.decisionMode} onChange={(event) => updateStep(index, { decisionMode: event.currentTarget.value as PolicyStep["decisionMode"] })}>
                    <option value="ANY">Stačí jeden schvalovatel</option>
                    <option value="ALL">Všichni schvalovatelé</option>
                  </select>
                </label>
                <fieldset className="approval-policy-approvers">
                  <legend>Schvalovatelé</legend>
                  {policyContext.approverOptions.map((option) => (
                    <label key={option.userId}>
                      <input
                        type="checkbox"
                        checked={step.approverUserIds.includes(option.userId)}
                        onChange={(event) => updateStep(index, {
                          approverUserIds: event.currentTarget.checked
                            ? [...step.approverUserIds, option.userId]
                            : step.approverUserIds.filter((id) => id !== option.userId),
                        })}
                      />
                      {option.displayName} · {option.role === "client_admin" ? "správce klienta" : "schvalovatel"}
                    </label>
                  ))}
                  {!policyContext.approverOptions.length && <p className="muted">V pracovním prostoru nejsou členové s rolí schvalovatel ani správce klienta.</p>}
                </fieldset>
                {policySteps.length > 1 && (
                  <button className="button button-secondary" type="button" onClick={() => setPolicySteps((current) => current.filter((_, stepIndex) => stepIndex !== index))}>
                    Odebrat krok {index + 1}
                  </button>
                )}
              </fieldset>
            ))}
            <div className="button-row">
              <button className="button button-secondary" type="button" disabled={policySteps.length >= 5} onClick={() => setPolicySteps((current) => [...current, { decisionMode: "ANY", approverUserIds: [] }])}>
                Přidat krok
              </button>
              <button className="button button-primary" type="submit" disabled={busy || policyLoading || policyContext.promotionType !== policyType || policyChainIds.length === 0 || policySteps.some((step) => step.approverUserIds.length === 0)}>
                Uložit nové pravidlo
              </button>
            </div>
          </form>
          {policyError && <p className="form-error" role="alert">{policyError}</p>}
          {policySaved && <p className="form-success" role="status">{policySaved}</p>}
        </details>
      )}
    </section>
  );
}

function toPolicySteps(context: ApprovalPolicyContext): PolicyStep[] {
  return context.policy?.steps.map((step) => ({
    decisionMode: step.decisionMode,
    approverUserIds: step.approverUserIds,
  })) ?? [{ decisionMode: "ANY", approverUserIds: [] }];
}

function decisionLabel(decision: string): string {
  if (decision === "APPROVE") return "schválil/a";
  if (decision === "RETURN") return "vrátil/a k doplnění";
  return "zamítl/a";
}