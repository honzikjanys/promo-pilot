"use client";

import { useCallback, useEffect, useState } from "react";
import styles from "./attachments.module.css";

type Attachment = { id: string; filename: string; byteSize: number; sha256: string };
type Revision = { id: string; revisionNo: number };

export function Attachments({ promotionId, currentRevisionId, revisions, editable }: {
  promotionId: string; currentRevisionId: string; revisions: Revision[]; editable: boolean;
}) {
  const [revisionId, setRevisionId] = useState(currentRevisionId);
  const [attachments, setAttachments] = useState<Attachment[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const endpoint = `/api/v1/promotions/${promotionId}/revisions/${revisionId}/attachments`;
  const canEdit = editable && revisionId === currentRevisionId;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      if (!response.ok) throw new Error("Přílohy se nepodařilo načíst.");
      const data = await response.json() as { attachments: Attachment[] };
      setAttachments(data.attachments);
      setError("");
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      setAttachments(null);
      setError("Přílohy se nepodařilo načíst. Zkuste to znovu.");
    }
  }, [endpoint]);
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Přílohy se nepodařilo načíst.");
        return response.json() as Promise<{ attachments: Attachment[] }>;
      })
      .then((data) => { setAttachments(data.attachments); setError(""); })
      .catch((reason: unknown) => {
        if (reason instanceof Error && reason.name === "AbortError") return;
        setAttachments(null); setError("Přílohy se nepodařilo načíst. Zkuste to znovu.");
      });
    return () => controller.abort();
  }, [endpoint]);

  async function upload() {
    if (!file) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: {
        "Content-Type": file.type, "X-Filename": encodeURIComponent(file.name),
      }, body: file });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? "Nahrání selhalo.");
      }
      setFile(null); setFileKey((value) => value + 1);
      setMessage("Příloha byla přidána.");
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Nahrání selhalo."); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(`${endpoint}/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Odebrání selhalo. Revize se mohla mezitím změnit.");
      setMessage("Příloha byla z konceptu odebrána.");
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Odebrání selhalo."); }
    finally { setBusy(false); }
  }

  return <section className={styles.attachments} aria-labelledby="attachments-heading">
    <h2 id="attachments-heading">Přílohy</h2>
    <p>PNG a JPEG, nejvýše 5 MiB na soubor a 10 příloh na revizi. PDF, Office a ostatní typy zatím nejsou podporovány.</p>
    <label htmlFor="attachment-revision">Revize</label>{" "}
    <select id="attachment-revision" value={revisionId} disabled={busy} onChange={(event) => {
      setAttachments(null); setError(""); setMessage(""); setRevisionId(event.target.value);
    }}>
      {revisions.map((revision) => <option key={revision.id} value={revision.id}>Revize {revision.revisionNo}{revision.id === currentRevisionId ? " (aktuální)" : ""}</option>)}
    </select>
    <p aria-live="polite">{message}</p>
    {error && <div role="alert">{error} <button type="button" onClick={() => void load()} disabled={busy}>Zkusit načíst znovu</button></div>}
    {!attachments && !error && <p role="status">Načítání příloh…</p>}
    {attachments && (attachments.length ? <ul className={styles.list}>
      {attachments.map((item) => <li key={item.id}>
        <a href={`/api/v1/attachments/${item.id}`}>{item.filename}</a>{" "}
        <span>({(item.byteSize / 1024 / 1024).toFixed(2)} MiB)</span>
        {canEdit && <button type="button" disabled={busy} onClick={() => void remove(item.id)} aria-label={`Odebrat ${item.filename}`}>Odebrat</button>}
      </li>)}
    </ul> : <p>Žádné přílohy v této revizi.</p>)}
    {canEdit && attachments && <div className={styles.upload}>
      {attachments.length >= 10 ? <p>Byl dosažen limit 10 příloh. Pro další nejprve některou odeberte.</p> : <>
        <label htmlFor="attachment-file">Vyberte obrázek PNG nebo JPEG</label>
        <input key={fileKey} id="attachment-file" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" disabled={busy} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
        <button type="button" disabled={busy || !file} onClick={() => void upload()}>{busy ? "Probíhá…" : "Nahrát přílohu"}</button>
      </>}
    </div>}
    {!canEdit && <p>V této revizi nelze přílohy měnit.</p>}
    <p>Další historické revize jsou dostupné na příslušné stránce historie.</p>
  </section>;
}
