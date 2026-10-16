"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AgencyAcceptance } from "@/lib/agency-service";
import type { ExportBatchSummary, ExportProfileSummary } from "@/lib/promotion-export-service";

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

const exportStatusLabels: Record<ExportBatchSummary["status"], string> = {
  GENERATED: "Vygenerováno, zatím nestaženo",
  DOWNLOADED: "Staženo, nahrání nepotvrzeno",
  UPLOAD_CONFIRMED: "Ruční potvrzení v PromoPilot",
  FAILED: "Selhalo",
};

function operationLabel(operation: AgencyAcceptance["revisionOperation"]): string {
  return operation === "CREATE" ? "Vytvoření" : operation === "CHANGE" ? "Změna" : "Zrušení";
}

function availableStatuses(status: AgencyAcceptance["status"]): AgencyAcceptance["status"][] {
  if (status === "NOT_SENT" || status === "NEEDS_INFORMATION") return ["RECEIVED"];
  if (status === "RECEIVED") return ["NEEDS_INFORMATION", "ACCEPTED", "DECLINED"];
  return [];
}

export function AgencyPortal({
  initialAcceptances,
  initialExportBatches,
  exportProfiles,
  exportPage,
  hasMoreExports,
}: {
  initialAcceptances: AgencyAcceptance[];
  initialExportBatches: ExportBatchSummary[];
  exportProfiles: ExportProfileSummary[];
  exportPage: number;
  hasMoreExports: boolean;
}) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [selectedStatuses, setSelectedStatuses] = useState<Record<string, AgencyAcceptance["status"]>>({});
  const [exportPendingId, setExportPendingId] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);

  async function readError(response: Response, fallback: string): Promise<string> {
    try {
      const payload = await response.json() as { error?: { message?: string } };
      return payload.error?.message ?? fallback;
    } catch {
      return fallback;
    }
  }

  async function generateExport(acceptance: AgencyAcceptance) {
    setExportPendingId(acceptance.id);
    setExportError(null);
    setExportSuccess(null);
    try {
      const response = await fetch("/api/v1/agency/exports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acceptanceId: acceptance.id,
          profileKey: "PROMOPILOT_CANONICAL",
          profileVersion: 1,
        }),
      });
      if (!response.ok) throw new Error(await readError(response, "Export se nepodařilo vytvořit."));
      setExportSuccess("Neměnná exportní dávka byla vytvořena. Stažení samo nepotvrzuje nahrání.");
      router.refresh();
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : "Export se nepodařilo vytvořit.");
    } finally {
      setExportPendingId(null);
    }
  }

  async function downloadExport(batch: ExportBatchSummary) {
    setExportPendingId(batch.id);
    setExportError(null);
    setExportSuccess(null);
    try {
      const response = await fetch(`/api/v1/agency/exports/${batch.id}/download`, { method: "POST" });
      if (!response.ok) throw new Error(await readError(response, "Soubor se nepodařilo stáhnout."));
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = batch.filename;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setExportSuccess(batch.status === "UPLOAD_CONFIRMED"
        ? "Původní soubor byl znovu stažen. Ruční potvrzení se nezměnilo."
        : "Soubor byl stažen. Nahrání zůstává nepotvrzené.");
      router.refresh();
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : "Soubor se nepodařilo stáhnout.");
    } finally {
      setExportPendingId(null);
    }
  }

  async function confirmExport(event: React.FormEvent<HTMLFormElement>, batch: ExportBatchSummary) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setExportPendingId(batch.id);
    setExportError(null);
    setExportSuccess(null);
    try {
      const response = await fetch(`/api/v1/agency/exports/${batch.id}/confirm-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedStatus: "DOWNLOADED",
          note: form.get("confirmationNote") || undefined,
          reference: form.get("confirmationReference") || undefined,
        }),
      });
      if (!response.ok) throw new Error(await readError(response, "Potvrzení se nepodařilo uložit."));
      setExportSuccess("Zaznamenali jste ruční potvrzení v PromoPilot. Stav v SalesApp nebyl ověřen ani změněn.");
      router.refresh();
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : "Potvrzení se nepodařilo uložit.");
    } finally {
      setExportPendingId(null);
    }
  }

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
      {exportError && <p className="form-error" role="alert">{exportError} <button className="text-button" type="button" onClick={() => router.refresh()}>Obnovit</button></p>}
      {exportSuccess && <p className="form-success" role="status">{exportSuccess}</p>}
      <section className="agency-export-profiles" aria-labelledby="agency-export-profiles-heading">
        <div><p className="eyebrow">VERZOVANÝ XLSX</p><h2 id="agency-export-profiles-heading">Exportní profily</h2></div>
        <ul className="agency-export-profile-list">
          {exportProfiles.map((profile) => (
            <li key={`${profile.profileKey}-${profile.version}`}>
              <div><strong>{profile.displayName}</strong><span>v{profile.version} · {profile.format}</span></div>
              {profile.generatable ? (
                <p className="muted">Kanonický formát PromoPilot. Mapování ani kompatibilita se SalesApp nejsou ověřeny.</p>
              ) : (
                <><p className="agency-export-warning">Referenční promoplán — neověřený. Cílový kontrakt není potvrzen a tento profil nelze generovat.</p>
                  <button className="button button-secondary" type="button" disabled title="Cílový importní kontrakt není ověřen">Neověřený profil</button></>
              )}
            </li>
          ))}
        </ul>
        <p className="agency-export-caveat">Stažení není potvrzením nahrání. Ruční potvrzení je pouze tvrzení koordinátora v PromoPilot; PromoPilot neověřuje stav SalesApp a export nemění agenturní přijetí.</p>
        <nav className="agency-export-panel-heading" aria-label="Stránky historie exportů">
          <button className="button button-secondary" type="button" disabled={exportPage <= 1}
            onClick={() => router.push(`/agency?exportPage=${exportPage - 1}`, { scroll: false })}>Novější dávky</button>
          <span>Historie exportů · strana {exportPage}</span>
          <button className="button button-secondary" type="button" disabled={!hasMoreExports}
            onClick={() => router.push(`/agency?exportPage=${exportPage + 1}`, { scroll: false })}>Starší dávky</button>
        </nav>
      </section>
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
            const isCurrentAcceptedRevision = acceptance.status === "ACCEPTED"
              && acceptance.revisionId === acceptance.acceptedRevisionId;
            const revisionBatches = initialExportBatches.filter((batch) =>
              batch.workspaceId === acceptance.workspaceId && batch.revisionId === acceptance.revisionId);
            const canonicalProfileAvailable = exportProfiles.some((profile) =>
              profile.profileKey === "PROMOPILOT_CANONICAL" && profile.version === 1 && profile.generatable);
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
                <section className="agency-export-panel" aria-label={`Export revize ${acceptance.revisionNo}`}>
                  <div className="agency-export-panel-heading">
                    <div><h3>Exporty revize</h3><p className="muted">Kanonický PromoPilot XLSX v1 · pouze tato revize</p></div>
                    {isCurrentAcceptedRevision && canonicalProfileAvailable && (
                      <button
                        className="button button-secondary"
                        type="button"
                        disabled={exportPendingId === acceptance.id}
                        onClick={() => generateExport(acceptance)}
                      >
                        {exportPendingId === acceptance.id ? "Vytvářím…" : "Vytvořit XLSX"}
                      </button>
                    )}
                  </div>
                  {acceptance.status === "ACCEPTED" && !isCurrentAcceptedRevision && (
                    <p className="muted">Tato přijatá revize již není účinná; novou dávku z ní nelze vytvořit.</p>
                  )}
                  {revisionBatches.length === 0 ? (
                    <p className="muted">Pro tuto revizi zatím není vytvořená exportní dávka.</p>
                  ) : (
                    <ul className="agency-export-batch-list">
                      {revisionBatches.map((batch) => (
                        <li key={batch.id}>
                          <div className="agency-export-batch-heading">
                            <strong>{operationLabel(batch.operation)} · revize #{batch.revisionNo}</strong>
                            <span className={`status agency-export-status-${batch.status.toLowerCase()}`}>
                              {exportStatusLabels[batch.status]}
                            </span>
                          </div>
                          <dl className="agency-export-batch-facts">
                            <div><dt>Vytvořeno</dt><dd>{historyTimestampFormatter.format(batch.createdAt)}</dd></div>
                            <div><dt>Soubor</dt><dd>{batch.filename}</dd></div>
                            <div className="agency-export-hash"><dt>SHA-256</dt><dd><code>{batch.sha256}</code></dd></div>
                            {batch.confirmedAt && <div><dt>Ruční potvrzení</dt><dd>{historyTimestampFormatter.format(batch.confirmedAt)}</dd></div>}
                            {batch.confirmationReference && <div><dt>Reference</dt><dd>{batch.confirmationReference}</dd></div>}
                            {batch.confirmationNote && <div><dt>Poznámka</dt><dd>{batch.confirmationNote}</dd></div>}
                          </dl>
                          {batch.status !== "FAILED" && (
                            <button
                              className="button button-secondary"
                              type="button"
                              disabled={exportPendingId === batch.id}
                              onClick={() => downloadExport(batch)}
                            >
                              {exportPendingId === batch.id ? "Stahuji…" : "Stáhnout původní XLSX"}
                            </button>
                          )}
                          {batch.status === "DOWNLOADED" && (
                            <form className="agency-export-confirm-form" onSubmit={(event) => confirmExport(event, batch)}>
                              <label>Poznámka k ručnímu potvrzení
                                <textarea name="confirmationNote" maxLength={2000} />
                              </label>
                              <label>Reference importu
                                <input name="confirmationReference" maxLength={160} />
                              </label>
                              <button className="button button-primary" type="submit" disabled={exportPendingId === batch.id}>
                                {exportPendingId === batch.id ? "Ukládám…" : "Potvrdit ruční nahrání"}
                              </button>
                              <p className="agency-export-caveat">Potvrzujete vlastní úkon v PromoPilot, nikoli přijetí souboru SalesApp.</p>
                            </form>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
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