"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AgencyAcceptance } from "@/lib/agency-service";

const statusLabels: Record<AgencyAcceptance["status"], string> = {
  NOT_SENT: "Čeká na převzetí v PromoPilot",
  RECEIVED: "Převzato v PromoPilot; nejde o nahrání do SalesApp",
  NEEDS_INFORMATION: "Vyžaduje doplnění",
  ACCEPTED: "Agenturou přijato",
  DECLINED: "Agenturou odmítnuto",
};

const historyTimestampFormatter = new Intl.DateTimeFormat("cs-CZ", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Prague",
});

function operationLabel(operation: AgencyAcceptance["revisionOperation"]): string {
  return operation === "CREATE" ? "Vytvoření" : operation === "CHANGE" ? "Změna" : "Zrušení";
}

function availableStatuses(status: AgencyAcceptance["status"]): AgencyAcceptance["status"][] {
  if (status === "NOT_SENT" || status === "NEEDS_INFORMATION") return ["RECEIVED"];
  if (status === "RECEIVED") return ["NEEDS_INFORMATION", "ACCEPTED", "DECLINED"];
  return [];
}

export function AgencyPortal({ initialAcceptances }: { initialAcceptances: AgencyAcceptance[] }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [selectedStatuses, setSelectedStatuses] = useState<Record<string, AgencyAcceptance["status"]>>({});

  async function submitDecision(event: React.FormEvent<HTMLFormElement>, acceptance: AgencyAcceptance) {
    event.preventDefault();
    setPendingId(acceptance.id);
    setError(null);
    setSuccess(null);
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`/api/v1/agency/acceptances/${acceptance.id}/decisions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedVersion: acceptance.version,
          status: form.get("status"),
          reason: form.get("reason") || undefined,
        }),
      });
      const payload = await response.json() as { error?: { message?: string } };
      if (!response.ok) throw new Error(payload.error?.message ?? "Změnu se nepodařilo uložit.");
      setSuccess("Stav přijetí byl uložen.");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Změnu se nepodařilo uložit.");
    } finally {
      setPendingId(null);
    }
  }

  return (
    <section className="agency-portal" aria-labelledby="agency-heading">
      <div className="page-heading">
        <div><p className="eyebrow">PŘIŘAZENÉ PRACOVNÍ PROSTORY</p><h1 id="agency-heading">Agenturní přijetí</h1></div>
        <span className="count-label">{initialAcceptances.length} revizí</span>
      </div>
      {error && <p className="form-error" role="alert">{error} <button className="text-button" type="button" onClick={() => router.refresh()}>Obnovit</button></p>}
      {success && <p className="form-success" role="status">{success}</p>}
      {initialAcceptances.length === 0 ? (
        <div className="empty-state"><h2>Žádné přiřazené revize k převzetí</h2><p>Schválené revize z přiřazených prostorů se zobrazí zde.</p></div>
      ) : (
        <ul className="agency-acceptance-list">
          {initialAcceptances.map((acceptance) => {
            const transitions = availableStatuses(acceptance.status);
            const selectedStatus = selectedStatuses[acceptance.id] ?? transitions[0];
            const isEffectiveCancellation = acceptance.status === "ACCEPTED"
              && acceptance.revisionOperation === "CANCEL"
              && acceptance.revisionId === acceptance.acceptedRevisionId;
            return (
              <li className="agency-acceptance" key={acceptance.id}>
                <div className="agency-acceptance-heading">
                  <div><p className="eyebrow">{acceptance.workspaceName} · {acceptance.promotionCode}</p><h2>{acceptance.revisionTitle}</h2></div>
                  <span className={`status agency-status-${acceptance.status.toLowerCase()}`}>
                    {isEffectiveCancellation ? "Akce zrušena" : statusLabels[acceptance.status]}
                  </span>
                </div>
                {isEffectiveCancellation && (
                  <p className="muted">Zrušení bylo přijato v PromoPilot; nejde o potvrzení nahrání do SalesApp.</p>
                )}
                <dl className="agency-revision-facts">
                  <div><dt>Revize</dt><dd>#{acceptance.revisionNo} · {acceptance.revisionId}</dd></div>
                  <div><dt>Operace</dt><dd>{operationLabel(acceptance.revisionOperation)}</dd></div>
                  {acceptance.changeReason && <div><dt>Důvod změny / zrušení</dt><dd>{acceptance.changeReason}</dd></div>}
                  <div><dt>Typ / produkt</dt><dd>{acceptance.promotionType} · {acceptance.productName}</dd></div>
                  <div><dt>Termín</dt><dd>{acceptance.startDate} – {acceptance.endDate}</dd></div>
                  <div><dt>Účinná agenturní revize</dt><dd>{acceptance.acceptedRevisionId
                    ? `#${acceptance.acceptedRevisionNo} · ${acceptance.acceptedRevisionId}`
                    : "Zatím žádná"}</dd></div>
                </dl>
                {acceptance.vsEffective && (
                  <section className="agency-revision-diff" aria-label={`Srovnání návrhu s účinnou revizí ${acceptance.vsEffective.revisionNo}`}>
                    <h3>Návrh oproti účinné revizi {acceptance.vsEffective.revisionNo}</h3>
                    {acceptance.vsEffective.diff.changes.length ? (
                      <ul>
                        {acceptance.vsEffective.diff.changes.map((change) => (
                          <li key={change.field}><strong>{change.label}:</strong> {change.before} → {change.after}</li>
                        ))}
                      </ul>
                    ) : <p className="muted">Základní údaje, operace, důvod, panel a dotazník se nezměnily.</p>}
                    {(acceptance.vsEffective.diff.stores.addedCount > 0 || acceptance.vsEffective.diff.stores.removedCount > 0) ? (
                      <div>
                        {acceptance.vsEffective.diff.stores.addedCount > 0 && (
                          <p><strong>Přidané prodejny ({acceptance.vsEffective.diff.stores.addedCount}):</strong> {acceptance.vsEffective.diff.stores.added
                            .map((store) => `${store.chainCode} · ${store.storeCode}`).join(", ")}</p>
                        )}
                        {acceptance.vsEffective.diff.stores.removedCount > 0 && (
                          <p><strong>Odebrané prodejny ({acceptance.vsEffective.diff.stores.removedCount}):</strong> {acceptance.vsEffective.diff.stores.removed
                            .map((store) => `${store.chainCode} · ${store.storeCode}`).join(", ")}</p>
                        )}
                      </div>
                    ) : <p className="muted">Rozsah prodejen se nezměnil.</p>}
                  </section>
                )}
                <section className="agency-revision-scope" aria-label="Zmrazený rozsah prodejen">
                  <h3>Zmrazený rozsah ({acceptance.stores.length})</h3>
                  {acceptance.stores.length > 0 ? (
                    <ul>{acceptance.stores.map((store) => <li key={`${store.chainCode}-${store.storeCode}`}><span>{store.chainCode} · {store.storeCode}</span><strong>{store.name}</strong><span>{store.city ?? ""}</span></li>)}</ul>
                  ) : <p className="muted">Revize nemá uložený rozsah prodejen.</p>}
                </section>
                <details className="agency-snapshot-details">
                  <summary>Úplný zmrazený obsah revize</summary>
                  <pre>{JSON.stringify({ promotion: acceptance.revisionSnapshot, questionnaire: acceptance.questionnaireSnapshot }, null, 2)}</pre>
                </details>
                <ol className="agency-history">
                  {acceptance.history.map((entry) => <li key={entry.version}><span>{entry.toStatus}</span><span>{entry.actorName ?? "Systém"}</span><time dateTime={entry.createdAt.toISOString()}>{historyTimestampFormatter.format(entry.createdAt)}</time>{entry.reason && <span>{entry.reason}</span>}</li>)}
                </ol>
                {transitions.length > 0 && (
                  <form className="agency-decision-form" onSubmit={(event) => submitDecision(event, acceptance)}>
                    <label>Nový stav
                      <select
                        name="status"
                        value={selectedStatus}
                        onChange={(event) => setSelectedStatuses((current) => ({
                          ...current,
                          [acceptance.id]: event.currentTarget.value as AgencyAcceptance["status"],
                        }))}
                      >
                        {transitions.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
                      </select>
                    </label>
                    <label>Důvod <span className="muted">(povinný při žádosti o doplnění nebo odmítnutí)</span>
                      <textarea
                        name="reason"
                        maxLength={2000}
                        required={selectedStatus === "NEEDS_INFORMATION" || selectedStatus === "DECLINED"}
                      />
                    </label>
                    <button className="button button-primary" type="submit" disabled={pendingId === acceptance.id}>
                      {pendingId === acceptance.id ? "Ukládám…" : "Uložit stav"}
                    </button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}