"use client";

import { useEffect, useRef, useState } from "react";
import { canonicalStatuses, importFields, mergeProfileStatuses, profileFormValues, safeImportEvidenceUrl, type CanonicalStatus, type CommitImportInput, type ImportBatchView, type ImportField, type ImportMapping, type ImportProfile } from "@/lib/status-import-contract";
import styles from "./status-import.module.css";

interface Table { sheets: string[]; headers: string[]; rows: string[][] }
interface Overview {
  imports: { batches: { id: string; status: string; receivedAt: string; sourceSystem: string; insertedCount: number; duplicateCount: number }[]; hasMore: boolean };
  observations: { observations: { id: string | null; promotionCode: string; storeCode: string; revisionNo: number; revisionKnown: boolean; currentScope: boolean; status: string | null; conflict: boolean; metadataAmbiguous: boolean; sourceSystem: string | null; sourceRecordId: string | null; observedAt: string | null; observedDate: string; precision: string; importedAt: string | null; receivedAt: string | null; committedBy: string | null; correctionOf: string | null; correctionReason: string | null; correctedBy: string | null; superseded: boolean; reasonCode: string | null; reasonText: string | null; evidenceUrl: string | null }[]; hasMore: boolean };
}
type ObservationRow = Overview["observations"]["observations"][number];
const labels: Record<ImportField, string> = {
  promotion_code: "Kód promoce", promotion_id: "UUID promoce", store_code: "Kód prodejny", chain_code: "Kód řetězce", store_id: "UUID prodejny",
  observed_at: "Datum / čas kontroly", status: "Status zdroje", source_record_id: "ID záznamu zdroje", promotion_revision: "Revize promoce",
  questionnaire_revision: "Revize dotazníku", reason_code: "Kód důvodu", reason_text: "Důvod", evidence_url: "Odkaz na důkaz",
};
const displayDate = (text: string) => text.split("-").reverse().join(". ");
const displayTime = (text: string) => new Date(text).toLocaleString("cs-CZ", { timeZone: "Europe/Prague" });
function defaultStatuses(values: string[]): Record<string, CanonicalStatus | ""> {
  return Object.fromEntries([...new Set(values)].map((value) => [value, canonicalStatuses.includes(value as CanonicalStatus) ? value as CanonicalStatus : ""]));
}
export function ObservationStatus({ status, conflict }: { status: string | null; conflict: boolean }) {
  return <strong>{conflict ? "Konflikt statusů – neověřeno" : status ?? "Neznámý status"}</strong>;
}
export function ObservationRowView({ row, history }: { row: ObservationRow; history: boolean }) {
  const evidenceUrl = safeImportEvidenceUrl(row.evidenceUrl);
  const ambiguous = row.metadataAmbiguous && !history;
  return <tr>
    <td>{row.promotionCode}<br />{row.storeCode}</td>
    <td>{row.revisionNo} · {row.currentScope ? "aktuální rozsah" : "historický rozsah"}<br />{!row.revisionKnown && "Revize výsledku neověřena"}</td>
    <td>{ambiguous ? `${displayDate(row.observedDate)} (společné datum)` : row.precision === "DATE" ? `${displayDate(row.observedDate)} (pouze datum)` : displayTime(row.observedAt!)}</td>
    <td><ObservationStatus status={row.status} conflict={row.conflict} />{row.metadataAmbiguous && <><br /><strong>{history ? "Součást více současných reportů; historie zobrazuje původní událost, nejde o vybraný poslední výsledek." : "Více současných reportů; metadata jsou nejednoznačná."}</strong></>}{!ambiguous && row.reasonCode && <><br /><strong>Kód důvodu: {row.reasonCode}</strong><br /></>}{!ambiguous && row.reasonText}{!ambiguous && evidenceUrl && <><br /><a href={evidenceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Otevřít důkaz</a></>}</td>
    <td>{ambiguous ? "Metadata nejsou jednoznačná." : <>{row.sourceSystem} · ID zdroje: {row.sourceRecordId ?? "neuvedeno"}<br />UUID pozorování: {row.id}<br />{row.receivedAt && `Přijato: ${displayTime(row.receivedAt)} · `}{row.importedAt && `Importováno: ${displayTime(row.importedAt)}`}<br />Potvrdil: {row.committedBy}{row.correctionOf && <><br />Oprava pozorování: {row.correctionOf}<br />Důvod opravy: {row.correctionReason}</>} {row.superseded && <><br />Nahrazeno opravou: {row.correctedBy}</>}</>}</td>
  </tr>;
}
async function jsonRequest<Result>(url: string, init?: RequestInit): Promise<Result> {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? "Požadavek se nezdařil.");
  return body as Result;
}

export function StatusImportPortal({ workspaces }: { workspaces: { id: string; name: string }[] }) {
  const [workspace, setWorkspace] = useState(workspaces[0]?.id ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<"CSV" | "XLSX">("CSV");
  const [delimiter, setDelimiter] = useState("auto");
  const [worksheet, setWorksheet] = useState("");
  const [xlsxPrecision, setXlsxPrecision] = useState<"" | "DATE" | "TIMESTAMP">("");
  const [xlsxOffset, setXlsxOffset] = useState("");
  const [sheets, setSheets] = useState<string[]>([]);
  const [table, setTable] = useState<Table | null>(null);
  const [columns, setColumns] = useState<ImportMapping["columns"]>({});
  const [statuses, setStatuses] = useState<Record<string, CanonicalStatus | "">>({});
  const [source, setSource] = useState("");
  const [correctionMode, setCorrectionMode] = useState(false);
  const [correctionId, setCorrectionId] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [batch, setBatch] = useState<ImportBatchView | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [acknowledgement, setAcknowledgement] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [history, setHistory] = useState(false);
  const [importPage, setImportPage] = useState(1);
  const [observationPage, setObservationPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [profiles, setProfiles] = useState<ImportProfile[] | null>(null);
  const [profilePage, setProfilePage] = useState(1);
  const [profilesMore, setProfilesMore] = useState(false);
  const [profileRefresh, setProfileRefresh] = useState(0);
  const [selectedProfile, setSelectedProfile] = useState<ImportProfile | null>(null);
  const [profileName, setProfileName] = useState("");
  const [profileApplied, setProfileApplied] = useState(false);
  const retry = useRef<{ batchId: string; input: CommitImportInput } | null>(null);

  useEffect(() => {
    if (!workspace) return;
    const controller = new AbortController();
    jsonRequest<{ profiles: ImportProfile[]; hasMore: boolean }>(`/api/v1/agency/imports/profiles?workspaceId=${workspace}&page=${profilePage}`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) { setProfiles(data.profiles); setProfilesMore(data.hasMore); } })
      .catch((failure: unknown) => { if (!controller.signal.aborted) { setProfiles([]); setError(failure instanceof Error ? failure.message : "Profily se nepodařilo načíst."); } });
    return () => controller.abort();
  }, [workspace, profilePage, profileRefresh]);

  useEffect(() => {
    if (!workspace) return;
    const controller = new AbortController();
    jsonRequest<Overview>(`/api/v1/agency/imports?workspaceId=${workspace}&page=${importPage}&observationPage=${observationPage}&history=${history}`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setOverview(data); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Přehled se nepodařilo načíst."); });
    return () => controller.abort();
  }, [workspace, importPage, observationPage, history, refresh]);

  function clearPreview() { setTable(null); setBatch(null); setError(""); setNotice(""); setAcknowledged(false); setAcknowledgement(""); retry.current = null; }
  function applyProfile(profile: ImportProfile) {
    clearPreview(); setSelectedProfile(profile); setProfileName(profile.name); setProfileApplied(true);
    const values = profileFormValues(profile);
    setFormat(values.format); setDelimiter(values.delimiter); setWorksheet(values.worksheet);
    setXlsxPrecision(values.xlsxTime?.precision ?? ""); setXlsxOffset(values.xlsxTime?.precision === "TIMESTAMP" ? values.xlsxTime.offset : "");
    setSheets([]); setSource(values.source); setColumns(values.columns); setStatuses(values.statuses);
    setCorrectionMode(false); setCorrectionId(""); setCorrectionReason("");
    setNotice("Profil načten. Vyberte odpovídající soubor a načtěte jeho sloupce.");
  }
  async function saveProfile(update: boolean) {
    await perform(async () => {
      if (Object.values(statuses).some((value) => !value)) throw new Error("Přiřaďte všechny statusy zdroje.");
      const mapping = { version: 1, sourceSystem: source, columns, statuses, mode: "ATOMIC", timeContract: "ISO_DATE_OR_OFFSET", ...xlsxTimeSetting() };
      const fileSelection = format === "CSV" ? { format, ...(delimiter === "auto" ? {} : { delimiter }) } : { format, worksheet };
      const query = `workspaceId=${workspace}${update && selectedProfile ? `&profileId=${selectedProfile.id}` : ""}`;
      const input = { name: profileName, mapping, fileSelection, ...(update && selectedProfile ? { expectedVersion: selectedProfile.version } : {}) };
      const result = await jsonRequest<{ profile: ImportProfile }>(`/api/v1/agency/imports/profiles?${query}`, { method: update ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      setSelectedProfile(result.profile); setProfileName(result.profile.name); setProfileRefresh((value) => value + 1);
      setNotice("Profil uložen. Existující dávky zůstávají beze změny.");
    });
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : "Akce se nezdařila. Zkuste ji opakovat."); }
    finally { setBusy(false); }
  }
  function xlsxTimeSetting() {
    if (format !== "XLSX" || !xlsxPrecision) return {};
    return { xlsxTime: xlsxPrecision === "DATE" ? { precision: "DATE" } : { precision: "TIMESTAMP", offset: xlsxOffset } };
  }
  function upload(action: "inspect" | "preview") {
    return perform(async () => {
      if (!file) throw new Error("Vyberte soubor.");
      if (file.size > 5 * 1024 * 1024) throw new Error("Limit souboru je 5 MiB.");
      const body = new FormData();
      body.set("file", file); body.set("action", action); body.set("format", format);
      if (format === "CSV" && delimiter !== "auto") body.set("delimiter", delimiter);
      if (format === "XLSX" && worksheet) body.set("worksheet", worksheet);
      if (action === "preview") {
        if (Object.values(statuses).some((value) => !value)) throw new Error("Přiřaďte všechny statusy zdroje.");
        body.set("mapping", JSON.stringify({ version: 1, sourceSystem: source, columns, statuses, mode: "ATOMIC", timeContract: "ISO_DATE_OR_OFFSET", ...xlsxTimeSetting(),
          ...(correctionMode ? { correction: { expectedObservationId: correctionId.trim(), reason: correctionReason.trim() } } : {}) }));
      }
      if (action === "inspect") {
        if (format === "XLSX" && worksheet && !sheets.length) {
          const discovery = new FormData();
          discovery.set("file", file); discovery.set("action", "inspect"); discovery.set("format", "XLSX");
          const available = await jsonRequest<Table>(`/api/v1/agency/imports?workspaceId=${workspace}`, { method: "POST", body: discovery });
          setSheets(available.sheets);
          if (!available.sheets.includes(worksheet)) { setNotice("List z profilu v souboru chybí. Vyberte jiný list a načtěte sloupce."); return; }
        }
        const result = await jsonRequest<Table>(`/api/v1/agency/imports?workspaceId=${workspace}`, { method: "POST", body });
        setSheets(result.sheets); setTable(result.headers.length ? result : null); setBatch(null);
        const autoColumns = Object.fromEntries(importFields.filter((field) => result.headers.includes(field)).map((field) => [field, field]));
        if (!profileApplied) setColumns(autoColumns);
        const statusIndex = result.headers.indexOf(profileApplied ? columns.status ?? "" : "status");
        const foundStatuses = statusIndex < 0 ? {} : defaultStatuses(result.rows.map((row) => row[statusIndex].trim()));
        setStatuses((previous) => profileApplied ? mergeProfileStatuses(previous, foundStatuses) : foundStatuses);
        if (profileApplied && result.headers.length && Object.values(columns).some((header) => !result.headers.includes(header!))) setNotice("Některé sloupce profilu v souboru chybí; upravte mapování.");
        if (result.sheets.length && !worksheet) setNotice("Vyberte list se statusy.");
      } else {
        const result = await jsonRequest<{ batch: ImportBatchView }>(`/api/v1/agency/imports?workspaceId=${workspace}`, { method: "POST", body });
        setBatch(result.batch); setAcknowledged(false); setAcknowledgement(""); retry.current = null; setRefresh((value) => value + 1);
      }
    });
  }
  function selectStatusColumn(header: string) {
    const index = table?.headers.indexOf(header) ?? -1;
    setStatuses(index < 0 ? {} : defaultStatuses(table!.rows.map((row) => row[index].trim())));
  }
  async function loadBatch(id: string, page = 1) {
    await perform(async () => {
      const result = await jsonRequest<{ batch: ImportBatchView }>(`/api/v1/agency/imports/${id}?page=${page}`);
      setBatch(result.batch); setAcknowledged(false); setAcknowledgement(""); retry.current = null;
    });
  }
  async function commit() {
    if (!batch) return;
    await perform(async () => {
      const note = batch.counts.warnings ? acknowledgement.trim() : undefined;
      if (!retry.current || retry.current.batchId !== batch.id || retry.current.input.acknowledgement !== note) {
        retry.current = { batchId: batch.id, input: { expectedVersion: batch.version, idempotencyKey: crypto.randomUUID(), mode: "ATOMIC", ...(note ? { acknowledgement: note } : {}) } };
      }
      const result = await jsonRequest<{ batch: ImportBatchView }>(`/api/v1/agency/imports/${batch.id}/commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(retry.current.input) });
      setBatch(result.batch); setRefresh((value) => value + 1);
      setNotice(`Import potvrzen: ${result.batch.insertedCount} zapsaných pozorování včetně oprav, ${result.batch.duplicateCount} duplicit beze změny.`);
    });
  }

  if (!workspaces.length) return <p className="empty-state">Nemáte přiřazený pracovní prostor pro import.</p>;
  return <div className={styles.portal}>
    <label>Pracovní prostor<select value={workspace} disabled={busy} onChange={(event) => { setWorkspace(event.target.value); clearPreview(); setProfiles(null); setProfilePage(1); setSelectedProfile(null); setProfileName(""); setProfileApplied(false); setXlsxPrecision(""); setXlsxOffset(""); setColumns({}); setStatuses({}); setSource(""); setCorrectionMode(false); setCorrectionId(""); setCorrectionReason(""); setOverview(null); setImportPage(1); setObservationPage(1); }}>{workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    {error && <p role="alert" className="form-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {busy && <p role="status">Zpracovávám…</p>}
    <section className="reference-section" aria-labelledby="profiles-heading">
      <h2 id="profiles-heading">Uložené importní profily</h2>
      {profiles === null ? <p role="status">Načítám profily…</p> : profiles.length === 0 ? <p>Na této stránce nejsou profily.</p> : <ul>{profiles.map((profile) => <li key={profile.id}>{profile.name} · verze {profile.version} <button type="button" className="button-secondary" disabled={busy} onClick={() => applyProfile(profile)}>Načíst do formuláře</button></li>)}</ul>}
      <div className="button-row"><button type="button" className="button-secondary" disabled={busy || profilePage <= 1} onClick={() => { setProfiles(null); setProfilePage((value) => value - 1); }}>Předchozí</button><span>Strana {profilePage}</span><button type="button" className="button-secondary" disabled={busy || !profilesMore} onClick={() => { setProfiles(null); setProfilePage((value) => value + 1); }}>Další</button><button type="button" className="button-secondary" disabled={busy} onClick={() => { setProfiles(null); setProfileRefresh((value) => value + 1); }}>Obnovit profily</button></div>
      <label>Název profilu<input value={profileName} maxLength={100} disabled={busy} onChange={(event) => setProfileName(event.target.value)} /></label>
      <div className="button-row"><button type="button" className="button-secondary" disabled={busy || !table || !profileName.trim()} onClick={() => void saveProfile(false)}>Uložit nový profil</button><button type="button" className="button-secondary" disabled={busy || !table || !selectedProfile || !profileName.trim()} onClick={() => void saveProfile(true)}>Aktualizovat načtený profil{selectedProfile ? ` (verze ${selectedProfile.version})` : ""}</button></div>
      {profileApplied && <button type="button" className="button-secondary" disabled={busy} onClick={() => { setProfileApplied(false); setSelectedProfile(null); setXlsxPrecision(""); setXlsxOffset(""); setColumns({}); setStatuses({}); setFormat(file?.name.toLowerCase().endsWith(".xlsx") ? "XLSX" : "CSV"); setWorksheet(""); setSheets([]); clearPreview(); }}>Použít ruční nastavení</button>}
      <p>Oprava konkrétního pozorování se do profilu neukládá. Změny profilu neovlivní existující dávky.</p>
    </section>
    <section className="reference-section" aria-labelledby="upload-heading">
      <h2 id="upload-heading">Nová dávka</h2>
      <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void upload("inspect"); }}>
        <div className={styles.grid}>
          <label>Soubor CSV / XLSX<input type="file" accept=".csv,.xlsx" disabled={busy} required onChange={(event) => { const chosen = event.target.files?.[0] ?? null; setFile(chosen); if (!profileApplied) { setFormat(chosen?.name.toLowerCase().endsWith(".xlsx") ? "XLSX" : "CSV"); setWorksheet(""); setXlsxPrecision(""); setXlsxOffset(""); } setSheets([]); clearPreview(); }} /></label>
          {format === "CSV" ? <label>Oddělovač<select value={delimiter} disabled={busy} onChange={(event) => { setDelimiter(event.target.value); clearPreview(); }}><option value="auto">Automaticky, pouze jednoznačný</option><option value=";">Středník</option><option value=",">Čárka</option><option value={"\t"}>Tabulátor</option></select></label> : <label>List<select value={worksheet} disabled={busy || !sheets.length} onChange={(event) => { setWorksheet(event.target.value); clearPreview(); }}><option value="">Vyberte list</option>{worksheet && !sheets.includes(worksheet) && <option value={worksheet}>{worksheet} (z profilu)</option>}{sheets.map((name) => <option key={name}>{name}</option>)}</select></label>}
          <label>Zdrojový systém<input required value={source} maxLength={80} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" placeholder="napr. salesapp" disabled={busy} onChange={(event) => { setSource(event.target.value); setBatch(null); }} /></label>
        </div>
        <button className="button button-secondary" disabled={busy || !file} type="submit">Načíst sloupce</button>
      </form>
      {table && <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void upload("preview"); }}>
        {format === "XLSX" && <><label>Interpretace excelových číselných a datových buněk v datu kontroly<select value={xlsxPrecision} disabled={busy} onChange={(event) => { setXlsxPrecision(event.target.value as "" | "DATE" | "TIMESTAMP"); setXlsxOffset(""); setBatch(null); }}><option value="">Pouze ISO text (excelové hodnoty odmítnout)</option><option value="DATE">Pouze datum bez času</option><option value="TIMESTAMP">Datum a čas s pevným offsetem</option></select></label>
          {xlsxPrecision === "TIMESTAMP" && <label>Offset zdrojového času (Z nebo např. +02:00)<input value={xlsxOffset} required placeholder="+02:00" disabled={busy} onChange={(event) => { setXlsxOffset(event.target.value); setBatch(null); }} /></label>}
          <p>Excel neukládá časové pásmo ani přesnost. Zvolte je podle zdroje; pevný offset nezohledňuje letní čas. Netextové identifikátory a ostatní netextové buňky jsou odmítnuty. Při načtení sloupců se netextové hodnoty nezobrazují.</p></>}
        <h3>Mapování sloupců</h3>
        <div className={styles.grid}>{importFields.map((field) => <label key={field}>{labels[field]}<select value={columns[field] ?? ""} disabled={busy} onChange={(event) => {
          const header = event.target.value;
          setColumns((previous) => { const next = { ...previous }; if (header) next[field] = header; else delete next[field]; return next; });
          setBatch(null); if (field === "status") selectStatusColumn(header);
        }}><option value="">Nepřiřazeno</option>{columns[field] && !table.headers.includes(columns[field]!) && <option value={columns[field]}>Chybí: {columns[field]}</option>}{table.headers.map((header) => <option key={header}>{header}</option>)}</select></label>)}</div>
        <h3>Mapování statusů</h3>
        <div className={styles.grid}>{Object.entries(statuses).slice(0, 51).map(([value, status]) => <label key={value}>Zdroj: {value || "(prázdný)"}<select required value={status} disabled={busy} onChange={(event) => { setStatuses((previous) => ({ ...previous, [value]: event.target.value as CanonicalStatus })); setBatch(null); }}><option value="">Vyberte status</option>{canonicalStatuses.map((item) => <option key={item}>{item}</option>)}</select></label>)}</div>
        <label className={styles.checkbox}><input type="checkbox" checked={correctionMode} disabled={busy} onChange={(event) => { setCorrectionMode(event.target.checked); setBatch(null); }} />Explicitní oprava pozorování</label>
        {correctionMode && <><p>Soubor musí obsahovat právě jeden řádek se stejným zdrojem, ID záznamu, promocí, revizí a prodejnou. UUID aktuálního pozorování najdete níže v přehledu. Původní záznam zůstane v historii.</p>
          <label>UUID opravovaného pozorování<input required value={correctionId} disabled={busy} onChange={(event) => { setCorrectionId(event.target.value); setBatch(null); }} /></label>
          <label>Důvod opravy<textarea required minLength={10} maxLength={2000} value={correctionReason} disabled={busy} onChange={(event) => { setCorrectionReason(event.target.value); setBatch(null); }} /></label></>}
        <button className="button button-primary" disabled={busy || !source.trim() || !Object.keys(statuses).length || Object.keys(statuses).length > 50} type="submit">Vytvořit náhled</button>
      </form>}
    </section>
    {batch && <section className="reference-section" aria-labelledby="preview-heading">
      <h2 id="preview-heading">{batch.status === "COMMITTED" ? "Potvrzená dávka" : "Náhled dávky"}</h2>
      <p>Zdroj: {batch.mapping.sourceSystem} · Celkem {batch.counts.total} · Chybné {batch.counts.errors} · Varování {batch.counts.warnings} · Duplicity {batch.counts.duplicates} · K zápisu {batch.counts.ready}</p>
      {batch.mapping.correction && <p>Explicitní oprava pozorování {batch.mapping.correction.expectedObservationId} · Důvod: {batch.mapping.correction.reason}</p>}
      {batch.status === "COMMITTED" && <p role="status">Vloženo {batch.insertedCount}, přeskočeno duplicit {batch.duplicateCount}. {batch.acknowledgement && `Zdůvodnění: ${batch.acknowledgement}`}</p>}
      <div className={styles.scroll}><table><caption>Řádky dávky, strana {batch.page}</caption><thead><tr><th>Řádek</th><th>Promoce / prodejna</th><th>Kontrola</th><th>Status</th><th>Výsledek validace</th></tr></thead><tbody>{batch.rows.map((row) => <tr key={row.row}><td>{row.row}</td><td>{row.normalized?.promotionCode ?? row.original.promotion_code ?? row.original.promotion_id}<br />{row.normalized?.storeCode ?? row.original.store_code ?? row.original.store_id}<br />{row.normalized?.revisionKnown === false && <strong>Revize výsledku neověřena; vazba na přijatý rozsah</strong>}</td><td>{row.normalized ? row.normalized.precision === "DATE" ? `${displayDate(row.normalized.observedDate)} (pouze datum)` : displayTime(row.normalized.observedAt!) : row.original.observed_at}</td><td>{row.normalized?.status ?? row.original.status}</td><td>{row.errors.map((text) => <p className="form-error" key={text}>{text}</p>)}{row.warnings.map((text) => <p key={text}>{text}</p>)}{row.duplicate ? "Duplicitní, beze změny" : !row.errors.length ? "Platný" : "Blokováno"}</td></tr>)}</tbody></table></div>
      <div className="button-row"><button className="button-secondary" disabled={busy || batch.page <= 1} onClick={() => void loadBatch(batch.id, batch.page - 1)}>Předchozí</button><button className="button-secondary" disabled={busy || !batch.hasMore} onClick={() => void loadBatch(batch.id, batch.page + 1)}>Další</button></div>
      <details><summary>Zmrazené mapování, verze {batch.mapping.version}</summary><p>{batch.fileSelection.format} · {batch.fileSelection.worksheet ?? (batch.fileSelection.delimiter === "\t" ? "Tabulátor" : batch.fileSelection.delimiter)} · ISO datum nebo čas s offsetem{batch.fileSelection.xlsxTime && ` · Excel: ${batch.fileSelection.xlsxTime.precision}${batch.fileSelection.xlsxTime.precision === "TIMESTAMP" ? `, offset ${batch.fileSelection.xlsxTime.offset}` : ""}`}</p><dl>{Object.entries(batch.mapping.columns).map(([field, header]) => <div key={field}><dt>{labels[field as ImportField]}</dt><dd>{header}</dd></div>)}{Object.entries(batch.mapping.statuses).map(([value, status]) => <div key={`status-${value}`}><dt>{value}</dt><dd>{status}</dd></div>)}</dl></details>
      {batch.status === "PREVIEW" && <div className="form-stack">
        {!!batch.counts.warnings && <><label className={styles.checkbox}><input type="checkbox" checked={acknowledged} disabled={busy} onChange={(event) => setAcknowledged(event.target.checked)} />Potvrzuji kontroly mimo termín</label><label>Zdůvodnění výjimky<textarea value={acknowledgement} minLength={10} maxLength={2000} disabled={busy} onChange={(event) => setAcknowledgement(event.target.value)} /></label></>}
        <button className="button button-primary" disabled={busy || batch.counts.errors > 0 || (!!batch.counts.warnings && (!acknowledged || acknowledgement.trim().length < 10))} onClick={() => void commit()}>Potvrdit celou dávku</button>
      </div>}
    </section>}
    <section className="reference-section" aria-labelledby="observations-heading"><div className="page-heading"><h2 id="observations-heading">Pozorování</h2><label className={styles.checkbox}><input type="checkbox" checked={history} disabled={busy} onChange={(event) => { setHistory(event.target.checked); setObservationPage(1); setOverview(null); }} />Celá historie</label></div>
      {!overview ? <p role="status">{error ? "Přehled není dostupný." : "Načítám pozorování…"}</p> : !overview.observations.observations.length ? <p>Žádná pozorování.</p> : <div className={styles.scroll}><table><caption>{history ? "Historie kontrol" : "Poslední kontrola pro každou promoci, revizi a prodejnu"}</caption><thead><tr><th>Promoce / prodejna</th><th>Revize</th><th>Kontrola</th><th>Status / důvod</th><th>Zdroj / importováno</th></tr></thead><tbody>{overview.observations.observations.map((row) => <ObservationRowView key={row.id ?? `${row.promotionCode}:${row.storeCode}:${row.revisionNo}`} row={row} history={history} />)}</tbody></table></div>}
      <div className="button-row"><button className="button-secondary" disabled={busy || observationPage <= 1} onClick={() => { setObservationPage((value) => value - 1); setOverview(null); }}>Předchozí</button><span>Strana {observationPage}</span><button className="button-secondary" disabled={busy || !overview?.observations.hasMore} onClick={() => { setObservationPage((value) => value + 1); setOverview(null); }}>Další</button><button className="button-secondary" disabled={busy} onClick={() => { setError(""); setRefresh((value) => value + 1); }}>Obnovit</button></div>
    </section>
    <section className="reference-section" aria-labelledby="batches-heading"><h2 id="batches-heading">Historie dávek</h2>
      {overview && !overview.imports.batches.length && <p>Žádné importní dávky.</p>}
      <ul className={styles.batches}>{overview?.imports.batches.map((item) => <li key={item.id}><span>{displayTime(item.receivedAt)} · {item.sourceSystem} · {item.status === "COMMITTED" ? `Potvrzeno, ${item.insertedCount} nových / ${item.duplicateCount} duplicit` : "Náhled"}</span><button className="button-secondary" disabled={busy} onClick={() => void loadBatch(item.id)}>Otevřít dávku</button></li>)}</ul>
      <div className="button-row"><button className="button-secondary" disabled={busy || importPage <= 1} onClick={() => { setImportPage((value) => value - 1); setOverview(null); }}>Předchozí</button><span>Strana {importPage}</span><button className="button-secondary" disabled={busy || !overview?.imports.hasMore} onClick={() => { setImportPage((value) => value + 1); setOverview(null); }}>Další</button></div>
    </section>
  </div>;
}