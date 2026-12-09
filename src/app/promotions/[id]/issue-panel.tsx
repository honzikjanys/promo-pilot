"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import styles from "./issue-panel.module.css";

type Candidate = {
  observationId: string; storeCode: string; chainCode: string; name: string;
  observedDate: string; reasonCode: string | null; reasonText: string | null;
};
type Issue = { issueId: string; observationId: string; status: string; version: number; observedDate: string };
type ListedIssue = Issue & { storeCode: string; chainCode: string; storeName: string };
type Event = { id: string; eventType: string; occurredAt: string; payload: Record<string, unknown> };
type Reason = { catalogVersionId: string; code: string; label: string };
type Catalog = { catalogVersionId: string; label: string; entries: { code: string; label: string; provisional: boolean }[] };
type Detail = { issue: Issue; events: Event[] };
type CandidatePage = { candidates: Candidate[] | null; page: number; hasMore: boolean };
export type IssueInitialData = {
  candidates: Candidate[] | null; candidatePage: number; candidatesHasMore: boolean;
  issues: ListedIssue[]; hasMore: boolean;
};
const statusLabels: Record<string, string> = {
  OPEN: "Otevřený", IN_PROGRESS: "V řešení", RESOLVED: "Vyřešený", VERIFIED: "Ověřený",
};
const eventLabels: Record<string, string> = {
  CREATED: "Vytvoření", STATUS_CHANGED: "Změna stavu", ASSIGNED: "Přiřazení",
  DUE_DATE_CHANGED: "Změna termínu", ACTION_TAKEN: "Provedený zásah",
  PROPOSED_SOLUTION: "Návrh řešení", CAUSE_CONFIRMED: "Potvrzená příčina",
  COMMENT_ADDED: "Komentář",
};
const dateLabel = (date: string) => new Intl.DateTimeFormat("cs-CZ").format(new Date(`${date}T12:00:00`));

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new RequestError(body?.error?.message ?? "Požadavek se nezdařil. Zkuste to znovu.", response.status);
  }
  return response.json() as Promise<T>;
}
const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
export const issueWrites = {
  create: (promotionId: string, observationId: string) =>
    request(`/api/v1/promotions/${promotionId}/issues`, json("POST", { observationId })),
  reasons: (observationId: string, catalogVersionId: string, codes: string[]) =>
    request(`/api/v1/observations/${observationId}/reasons`, json("POST", { catalogVersionId, codes })),
  command: (issueId: string, expectedVersion: number, type: string, text: string) =>
    request(`/api/v1/issues/${issueId}`, json("PATCH", { expectedVersion, command: { type, text } })),
};
export const getCandidatePage = (promotionId: string, page: number) =>
  request<CandidatePage>(`/api/v1/promotions/${promotionId}/issues?resource=candidates&page=${page}`);

export function IssuePanel({ promotionId, canWrite, initialData }: {
  promotionId: string; canWrite: boolean; initialData: IssueInitialData | null;
}) {
  const router = useRouter();
  const [list, setList] = useState<{ issues: ListedIssue[]; page: number; hasMore: boolean } | null>(
    initialData && { issues: initialData.issues, page: 1, hasMore: initialData.hasMore });
  const [candidateList, setCandidateList] = useState<CandidatePage>({
    candidates: initialData?.candidates ?? null, page: initialData?.candidatePage ?? 1,
    hasMore: initialData?.candidatesHasMore ?? false,
  });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [observationId, setObservationId] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Reason[] | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [command, setCommand] = useState("action_taken");
  const [error, setError] = useState(initialData ? "" : "Problémy a pozorování se nepodařilo načíst.");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const endpoint = `/api/v1/promotions/${promotionId}/issues`;

  async function loadList(page: number) {
    const data = await request<{ issues: ListedIssue[]; page: number; hasMore: boolean }>(`${endpoint}?page=${page}`);
    setList(data);
  }
  async function loadCandidates(page: number) {
    setCandidateList({ candidates: null, page, hasMore: false });
    setCandidateList(await getCandidatePage(promotionId, page));
  }
  async function loadReasons(id: string) {
    const reasonData = await request<{ reasons: Reason[] }>(`/api/v1/observations/${id}/reasons`);
    const catalogData = canWrite ? await request<{ catalog: Catalog | null }>("/api/v1/reason-catalog") : null;
    setObservationId(id); setReasons(reasonData.reasons); setCatalog(catalogData?.catalog ?? null); setSelected([]);
  }
  async function loadDetail(issueId: string) {
    const data = await request<Detail>(`/api/v1/issues/${issueId}`);
    await loadReasons(data.issue.observationId);
    setDetail(data);
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(""); setMessage("");
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Požadavek se nezdařil. Zkuste to znovu."); }
    finally { setBusy(false); }
  }
  function showDetail(id: string) {
    setText(""); setCommand("action_taken"); setDetailId(id); setDetail(null); setObservationId(null); setReasons(null);
    void run(() => loadDetail(id));
  }
  function showReasons(id: string) {
    setText(""); setCommand("action_taken"); setDetailId(null); setDetail(null); setObservationId(id); setReasons(null);
    void run(() => loadReasons(id));
  }
  async function create(observationId: string) {
    await issueWrites.create(promotionId, observationId);
    setMessage("Problém byl vytvořen. Načítá se aktuální seznam.");
    await loadList(1);
    await loadCandidates(candidateList.page);
    router.refresh();
    setMessage("Problém byl vytvořen.");
  }
  async function saveReasons() {
    if (!observationId || !catalog || !selected.length) return;
    await issueWrites.reasons(observationId, catalog.catalogVersionId, selected);
    setMessage("Důvody byly přidány. Načítají se aktuální údaje.");
    if (detail) await loadDetail(detail.issue.issueId);
    else await loadReasons(observationId);
    await loadList(list?.page ?? 1);
    if (canWrite) await loadCandidates(candidateList.page);
    setMessage("Důvody byly přidány.");
  }
  async function saveCommand() {
    if (!detail) return;
    try {
      await issueWrites.command(detail.issue.issueId, detail.issue.version, command, text);
    } catch (reason) {
      if (reason instanceof RequestError && reason.status === 409) {
        setDetail(null);
        await loadDetail(detail.issue.issueId);
        await loadList(list?.page ?? 1);
        throw new Error("Problém se změnil. Aktuální detail byl načten; zkontrolujte text a zkuste uložení znovu.");
      }
      throw reason;
    }
    setText("");
    setMessage("Záznam byl uložen. Načítají se aktuální údaje.");
    await loadDetail(detail.issue.issueId);
    await loadList(list?.page ?? 1);
    setMessage("Záznam byl uložen.");
  }

  return <section className={styles.panel} aria-labelledby="issues-heading">
    <h2 id="issues-heading">Problémy a důvody</h2>
    <p>Problém je samostatný záznam; jeho uzavření nemění původní pozorování.</p>
    <p aria-live="polite">{message}{busy ? " Probíhá načítání nebo ukládání…" : ""}</p>
    {error && <div role="alert">{error} <button type="button" disabled={busy} onClick={() => {
      void run(async () => {
        await loadList(list?.page ?? 1);
        if (detailId) await loadDetail(detailId);
        else if (observationId) await loadReasons(observationId);
        router.refresh();
      });
    }}>Zkusit načíst znovu</button></div>}
    {canWrite && <>
      <h3>Aktuální jednoznačná pozorování ISSUE</h3>
      <p>Konfliktní, nejednoznačné a revizí neověřené výsledky nejsou nabízeny. Nejvýše 200 pozorování na stránku.</p>
      {candidateList.candidates === null && !busy && <div role="alert">Pozorování nelze načíst nebo k účinné revizi nemáte přístup.{" "}
        <button type="button" disabled={busy} onClick={() => void run(() => loadCandidates(candidateList.page))}>Zkusit načíst pozorování znovu</button></div>}
      {candidateList.candidates && (candidateList.candidates.length ? <ul>
        {candidateList.candidates.map((candidate) => <li key={candidate.observationId}>
          <strong>{candidate.chainCode} · {candidate.storeCode} · {candidate.name}</strong> — {dateLabel(candidate.observedDate)}
          {candidate.reasonCode && <p>Původní kód: {candidate.reasonCode}</p>}
          {candidate.reasonText && <p>Původní text: {candidate.reasonText}</p>}
          <button type="button" disabled={busy} onClick={() => void run(() => create(candidate.observationId))}>Založit problém</button>
          <button type="button" disabled={busy} onClick={() => showReasons(candidate.observationId)}>Důvody pozorování</button>
        </li>)}
      </ul> : <p>Žádná jednoznačná aktuální pozorování ISSUE na této stránce.</p>)}
      <nav aria-label="Stránkování pozorování ISSUE">
        <button type="button" disabled={busy || candidateList.page <= 1} onClick={() => void run(() => loadCandidates(candidateList.page - 1))}>Předchozí pozorování</button>
        {" "}Stránka {candidateList.page}{" "}
        <button type="button" disabled={busy || !candidateList.hasMore} onClick={() => void run(() => loadCandidates(candidateList.page + 1))}>Další pozorování</button>
        <button type="button" disabled={busy} onClick={() => void run(() => loadCandidates(candidateList.page))}>Obnovit pozorování</button>
      </nav>
    </>}
    <h3>Existující problémy</h3>
    {list ? list.issues.length ? <ul>
      {list.issues.map((issue) => <li key={issue.issueId}>
        {issue.chainCode} · {issue.storeCode} · {issue.storeName} — {dateLabel(issue.observedDate)} · {statusLabels[issue.status] ?? issue.status}{" "}
        <button type="button" disabled={busy} onClick={() => showDetail(issue.issueId)}>Zobrazit detail</button>
      </li>)}
    </ul> : <p>Žádné problémy na této stránce.</p> : !error && <p role="status">Načítání problémů…</p>}
    {list && <nav aria-label="Stránkování problémů">
      <button type="button" disabled={busy || list.page <= 1} onClick={() => void run(() => loadList(list.page - 1))}>Předchozí</button>
      {" "}Stránka {list.page}{" "}
      <button type="button" disabled={busy || !list.hasMore} onClick={() => void run(() => loadList(list.page + 1))}>Další</button>
    </nav>}
    {detail && <div className={styles.detail}>
      <h3>Detail problému</h3>
      <p>Stav: {statusLabels[detail.issue.status] ?? detail.issue.status} · pozorování: {dateLabel(detail.issue.observedDate)} · verze: {detail.issue.version}</p>
      <h4>Časová osa</h4>
      {detail.events.length ? <ol>{detail.events.map((event) => <li key={event.id}>
        {new Intl.DateTimeFormat("cs-CZ", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Prague" }).format(new Date(event.occurredAt))} · {eventLabels[event.eventType] ?? event.eventType}
        {event.eventType === "COMMENT_ADDED" && typeof event.payload.text === "string"
          ? <p style={{ whiteSpace: "pre-wrap" }}>{event.payload.text}</p>
          : Object.keys(event.payload).length > 0 && <pre>{JSON.stringify(event.payload, null, 2)}</pre>}
      </li>)}</ol> : <p>Žádné dostupné události.</p>}
    </div>}
    {observationId && reasons && <div className={styles.detail}>
      <h4>Strukturované důvody pozorování</h4>
      {reasons?.length ? <ul>{reasons.map((reason) => <li key={`${reason.catalogVersionId}-${reason.code}`}>{reason.label} ({reason.code})</li>)}</ul> : <p>Žádné strukturované důvody.</p>}
      {canWrite && (catalog ? <>
        <p>{catalog.label}. Původní kód a text z importu zůstávají beze změny. Uložené důvody nelze odebrat.</p>
        <fieldset disabled={busy}>
          <legend>Přidat důvody (nejvýše 8)</legend>
          {catalog.entries.filter((entry) => !reasons?.some((reason) =>
            reason.catalogVersionId === catalog.catalogVersionId && reason.code === entry.code)).map((entry) =>
            <label key={entry.code} className={styles.choice}>
              <input type="checkbox" checked={selected.includes(entry.code)}
                disabled={!selected.includes(entry.code) && selected.length >= 8}
                onChange={(event) => setSelected(event.target.checked ? [...selected, entry.code] : selected.filter((code) => code !== entry.code))} />
              {entry.label}{entry.provisional ? " (nepotvrzeno)" : ""}
            </label>)}
        </fieldset>
        <button type="button" disabled={busy || !selected.length} onClick={() => void run(saveReasons)}>Přidat vybrané důvody</button>
      </> : <p>Publikovaný číselník není dostupný.</p>)}
    </div>}
    {detail && canWrite && <div>
        <label htmlFor="issue-command">Typ záznamu</label>{" "}
        <select id="issue-command" value={command} disabled={busy} onChange={(event) => setCommand(event.target.value)}>
          <option value="action_taken">Provedený zásah</option><option value="proposed_solution">Návrh řešení</option>
          <option value="comment">Komentář</option>
        </select>
        <label className={styles.choice} htmlFor="issue-text">Text (10–2000 znaků)</label>
        <textarea id="issue-text" value={text} minLength={10} maxLength={2000} disabled={busy} onChange={(event) => setText(event.target.value)} />
        <button type="button" disabled={busy || text.trim().length < 10} onClick={() => void run(saveCommand)}>Uložit záznam</button>
    </div>}
  </section>;
}
