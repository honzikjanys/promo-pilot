"use client";

import { useState } from "react";
import type { listAgencyIssues } from "@/lib/issue-service";
import styles from "./agency-issues.module.css";

type List = Awaited<ReturnType<typeof listAgencyIssues>>;
type Detail = {
  issue: { issueId: string; version: number; status: string; assignedTo: string | null; dueAt: string | null };
  events: { id: string; eventType: string; actorKind: string; occurredAt: string;
    visibility: string; payload: Record<string, unknown> }[];
};
type Command = { type: string; [key: string]: unknown };
const statuses: Record<string, string> = { OPEN: "Otevřeno", IN_PROGRESS: "V řešení", RESOLVED: "Vyřešeno", VERIFIED: "Ověřeno" };
const transitions: Record<string, string> = { OPEN: "IN_PROGRESS", IN_PROGRESS: "RESOLVED", RESOLVED: "VERIFIED" };
const events: Record<string, string> = { CREATED: "Vytvoření", STATUS_CHANGED: "Změna stavu",
  ASSIGNED: "Změna přiřazení", DUE_DATE_CHANGED: "Změna termínu", ACTION_TAKEN: "Provedený zásah",
  PROPOSED_SOLUTION: "Navržené řešení", CAUSE_CONFIRMED: "Potvrzená příčina", COMMENT_ADDED: "Komentář" };
const timestamp = (value: string) => new Date(value).toLocaleString("cs-CZ", { timeZone: "Europe/Prague" });

function localDateTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
  return local.endsWith(":00.000Z") ? local.slice(0, 16)
    : local.endsWith(".000Z") ? local.slice(0, 19) : local.slice(0, 23);
}

function matchesLocalDateTime(date: Date, value: string) {
  const parts = /^(\d{4,})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(value);
  if (!parts) return false;
  return date.getFullYear() === Number(parts[1]) && date.getMonth() + 1 === Number(parts[2])
    && date.getDate() === Number(parts[3]) && date.getHours() === Number(parts[4])
    && date.getMinutes() === Number(parts[5]) && date.getSeconds() === Number(parts[6] ?? 0)
    && date.getMilliseconds() === Number((parts[7] ?? "").padEnd(3, "0"));
}

function localOffsetMilliseconds(date: Date) {
  const wallTime = new Date(0);
  wallTime.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  wallTime.setUTCHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
  return wallTime.getTime() - date.getTime();
}

function isAmbiguousLocalTime(date: Date, value: string) {
  const instant = date.getTime();
  const initialOffset = localOffsetMilliseconds(date);
  const checkedOffsets = new Set([initialOffset]);
  // Sample nearby zone offsets, including non-hour and historical second offsets,
  // then test whether another instant really maps to the same wall time.
  for (let minute = -48 * 60; minute <= 48 * 60; minute++) {
    const offset = localOffsetMilliseconds(new Date(instant + minute * 60_000));
    if (!Number.isFinite(offset) || checkedOffsets.has(offset)) continue;
    checkedOffsets.add(offset);
    if (matchesLocalDateTime(new Date(instant + initialOffset - offset), value)) return true;
  }
  return false;
}

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export async function agencyIssueRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, { ...options, cache: "no-store" });
  if (!response.ok) {
    if (response.status === 409) throw new RequestError("Problém se změnil nebo příkaz není povolen. Načtěte aktuální detail.", 409);
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? "Požadavek se nepodařilo dokončit.");
  }
  return response.json();
}

export function sendAgencyCommand(issueId: string, expectedVersion: number, command: Command) {
  return agencyIssueRequest(`/api/v1/issues/${encodeURIComponent(issueId)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion, command }),
  });
}

function eventDescription(event: Detail["events"][number]) {
  const p = event.payload;
  if (typeof p.text === "string") return p.text;
  if (event.eventType === "STATUS_CHANGED") return `${statuses[String(p.from)] ?? "—"} → ${statuses[String(p.to)] ?? "—"}`;
  if (event.eventType === "ASSIGNED") return p.to ? "Přiřazeno koordinátorovi." : "Přiřazení odebráno.";
  if (event.eventType === "DUE_DATE_CHANGED") return p.to ? `Nový termín: ${timestamp(String(p.to))}` : "Termín odebrán.";
  return "";
}

export function AgencyIssues({ initial, userId }: { initial: List | null; userId: string }) {
  const [list, setList] = useState(initial);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedLabel, setSelectedLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initial ? null : "Seznam problémů se nepodařilo načíst.");
  const [success, setSuccess] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState("action_taken");
  const [visibility, setVisibility] = useState("CLIENT");
  const [due, setDue] = useState("");

  async function loadList(page: number) {
    setList(await agencyIssueRequest(`/api/v1/agency/issues?page=${page}`) as List);
  }
  async function loadDetail(id: string) {
    const data = await agencyIssueRequest(`/api/v1/issues/${encodeURIComponent(id)}`) as Detail;
    setDetail(data);
    setDue(localDateTime(data.issue.dueAt));
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(null); setSuccess(null);
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : "Požadavek selhal."); }
    finally { setBusy(false); }
  }
  async function save(command: Command) {
    if (!detail) return;
    await run(async () => {
      try {
        await sendAgencyCommand(detail.issue.issueId, detail.issue.version, command);
      } catch (reason) {
        if (reason instanceof RequestError && reason.status === 409) {
          setDetail(null);
          await Promise.all([loadList(list?.page ?? 1), loadDetail(detail.issue.issueId)]);
          throw new Error("Problém se změnil nebo příkaz není povolen. Aktuální detail byl načten; zkontrolujte údaje a zkuste to znovu.");
        }
        throw reason;
      }
      setDetail(null);
      setText(""); setDue("");
      setSuccess("Změna byla uložena. Načítá se aktuální stav.");
      await Promise.all([loadList(1), loadDetail(detail.issue.issueId)]);
      setSuccess("Změna byla uložena.");
    });
  }
  return <section className={styles.root} aria-labelledby="agency-issues-heading" aria-busy={busy}>
    <h1 id="agency-issues-heading">Problémy přiřazených prostorů</h1>
    <p>Uzavření problému nemění poslední pozorování na prodejně.</p>
    {busy && <p role="status">Načítání nebo ukládání…</p>}
    {error && <div role="alert" className="form-error">{error}{" "}
      <button type="button" disabled={busy} onClick={() => run(async () => {
        await loadList(list?.page ?? 1);
        if (selected) await loadDetail(selected);
      })}>Načíst znovu</button></div>}
    {success && <p role="status" className="form-success">{success}</p>}
    {list && <>
      {list.issues.length === 0 ? <p>Žádné problémy na této stránce.</p> :
        <ul className={styles.list}>{list.issues.map((item) => <li key={item.issueId}>
          <strong>{item.workspaceName} · {item.promotionCode} · {item.promotionTitle}</strong>
          <p>{item.chainCode} {item.storeCode} · {item.storeName} · {statuses[item.status]} · pozorování {item.observedDate}</p>
          <p>Přiřazeno: {item.assignedName ?? "Nikdo"} · Termín: {item.dueAt ? `${timestamp(item.dueAt)} (Praha)` : "Nestanoven"}</p>
          <button type="button" disabled={busy} onClick={() => run(async () => {
            if (selected !== item.issueId) {
              setText(""); setKind("action_taken"); setVisibility("CLIENT");
            }
            setSelected(item.issueId);
            setSelectedLabel(`${item.workspaceName} · ${item.promotionCode} · ${item.promotionTitle} · ${item.chainCode} ${item.storeCode} · ${item.storeName}`);
            setDetail(null); setDue(""); await loadDetail(item.issueId);
          })}>Zobrazit detail</button>
        </li>)}</ul>}
      <nav aria-label="Stránkování problémů">
        <button type="button" disabled={busy || list.page <= 1} onClick={() => run(() => loadList(list.page - 1))}>Předchozí</button>
        {" "}Stránka {list.page}{" "}
        <button type="button" disabled={busy || !list.hasMore || list.page >= 1000} onClick={() => run(() => loadList(list.page + 1))}>Další</button>
      </nav>
    </>}
    {detail && <section className={styles.detail} aria-labelledby="agency-issue-detail">
      <h2 id="agency-issue-detail">Detail problému</h2>
      <p>{selectedLabel}</p>
      <p>Stav: {statuses[detail.issue.status] ?? detail.issue.status} · verze {detail.issue.version}</p>
      <h3>Historie</h3>
      <ol>{detail.events.map((event) => <li key={event.id}>
        <strong>{events[event.eventType] ?? event.eventType}</strong> · {event.actorKind === "AGENCY" ? "Agentura" : "Klient"} · {timestamp(event.occurredAt)} (Praha) · {event.visibility === "AGENCY_INTERNAL" ? "Interní agentura" : "Veřejné"}
        <p style={{ whiteSpace: "pre-wrap" }}>{eventDescription(event)}</p>
      </li>)}</ol>
      <div className={styles.controls}>
        {transitions[detail.issue.status] && <button type="button" disabled={busy} onClick={() => save({ type: "transition", status: transitions[detail.issue.status] })}>
          Změnit stav: {statuses[transitions[detail.issue.status]]}</button>}
        <button type="button" disabled={busy || detail.issue.assignedTo === userId} onClick={() => save({ type: "assignment", assignedTo: userId })}>Přiřadit mně</button>
        <button type="button" disabled={busy || detail.issue.assignedTo === null} onClick={() => save({ type: "assignment", assignedTo: null })}>Odebrat přiřazení</button>
      </div>
      <form onSubmit={(e) => {
        e.preventDefault();
        const date = new Date(due);
        if (!due || Number.isNaN(date.getTime())) { setError("Vyplňte platný termín."); return; }
        // An unchanged local time can represent two instants at a DST transition.
        if (detail.issue.dueAt && due === localDateTime(detail.issue.dueAt)) { setError("Termín se nezměnil."); return; }
        if (!matchesLocalDateTime(date, due)) {
          setError("Tento místní čas neexistuje kvůli změně času. Zvolte jiný čas."); return;
        }
        if (isAmbiguousLocalTime(date, due)) {
          setError("Tento místní čas je při změně času dvojznačný. Zvolte jednoznačný čas."); return;
        }
        void save({ type: "due_date", dueAt: date.toISOString() });
      }}>
        <label>Termín (místní čas počítače) <input type="datetime-local" required step="0.001" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <button disabled={busy}>Uložit termín</button><button type="button" disabled={busy || !detail.issue.dueAt} onClick={() => save({ type: "due_date", dueAt: null })}>Odebrat termín</button>
      </form>
      <form onSubmit={(e) => { e.preventDefault(); void save({ type: kind, text, visibility }); }}>
        <p>Po přechodu na jiný problém se rozepsaný záznam zahodí.</p>
        <label>Typ záznamu <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="action_taken">Provedený zásah</option><option value="proposed_solution">Navržené řešení</option>
          <option value="cause_confirmation">Explicitní potvrzení příčiny</option>
          <option value="comment">Komentář</option>
        </select></label>
        <label>Viditelnost <select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
          <option value="CLIENT">Veřejné pro klienta</option><option value="AGENCY_INTERNAL">Pouze interně agentura</option>
        </select></label>
        <label>Text záznamu <textarea required minLength={10} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} /></label>
        {kind === "cause_confirmation" && <p>Tento záznam výslovně potvrdí příčinu, nejde o pouhý návrh.</p>}
        <button disabled={busy}>Přidat záznam</button>
      </form>
    </section>}
  </section>;
}
