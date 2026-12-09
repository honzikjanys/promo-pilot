"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { CommentTarget, CommentVisibility, RecordComment } from "@/lib/comment-service";
import styles from "./record-comments.module.css";

type Thread = {
  comments: RecordComment[]; page: number; hasMore: boolean; canWrite: boolean; canUseInternal: boolean;
};

async function responseJson(response: Response) {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? "Požadavek se nepodařilo zpracovat.");
  return body;
}

export function RecordComments({ target, targetId }: { target: CommentTarget; targetId: string }) {
  // Target changes remount the thread, preventing cross-object drafts and stale requests.
  return <CommentThread key={`${target}/${targetId}`} target={target} targetId={targetId} />;
}

function CommentThread({ target, targetId }: { target: CommentTarget; targetId: string }) {
  const id = useId();
  const endpoint = `/api/v1/${target}/${encodeURIComponent(targetId)}/comments`;
  const [thread, setThread] = useState<Thread | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [posting, setPosting] = useState(false);
  const postingRef = useRef(false);
  const [text, setText] = useState("");
  const [visibility, setVisibility] = useState<CommentVisibility>("CLIENT");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [reload, setReload] = useState(0);

  const load = useCallback(async (requestedPage: number, signal?: AbortSignal) => {
    const body = await responseJson(await fetch(`${endpoint}?page=${requestedPage}`, { cache: "no-store", signal }));
    if (!Array.isArray(body.comments) || typeof body.canWrite !== "boolean" ||
      typeof body.canUseInternal !== "boolean" || typeof body.hasMore !== "boolean" ||
      body.page !== requestedPage) throw new Error("Server vrátil neplatnou odpověď.");
    return body as Thread;
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    load(page, controller.signal).then((body) => {
      if (!controller.signal.aborted) { setThread(body); setLoading(false); }
    }).catch((failure) => {
      if (!controller.signal.aborted) { setError(failure instanceof Error ? failure.message : "Načtení selhalo."); setLoading(false); }
    });
    return () => controller.abort();
  }, [load, page, reload]);

  function navigate(next: number) {
    setError(""); setLoading(true); setPage(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (postingRef.current) return;
    if ([...text.trim()].length < 10 || [...text.trim()].length > 2000) {
      setError("Komentář musí obsahovat 10–2000 znaků."); return;
    }
    postingRef.current = true;
    setPosting(true); setError(""); setSuccess("");
    try {
      const body = await responseJson(await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.trim(), visibility: thread?.canUseInternal ? visibility : "CLIENT" }),
      }));
      if (!body.comment?.id || typeof body.comment.text !== "string") throw new Error("Server nepotvrdil uložení komentáře.");
      setText("");
      setSuccess("Komentář byl uložen. Nelze jej upravit ani odstranit.");
      setLoading(true); setPage(1); setReload((value) => value + 1);
    } catch (failure) {
      // Preserve draft on all failures, including a possible 409; no automatic POST retry.
      setError(failure instanceof Error ? failure.message : "Uložení selhalo.");
    } finally { postingRef.current = false; setPosting(false); }
  }

  return (
    <section className={styles.thread} aria-labelledby={`${id}-heading`} aria-busy={loading || posting}>
      <h2 id={`${id}-heading`}>Komentáře</h2>
      <p className="muted">Klient–agentura: společná komunikace. Interní agentura: pouze přidělení koordinátoři.
        Komentáře nelze měnit ani mazat.</p>
      {loading && <p role="status">Načítám komentáře…</p>}
      {error && <div role="alert"><p>{error}</p>
        <button type="button" className="button" disabled={posting || loading} onClick={() => {
          setError(""); setLoading(true); setReload((value) => value + 1);
        }}>Znovu načíst komentáře</button>
      </div>}
      {success && <p role="status">{success}</p>}
      {!loading && thread && <>
        {thread.comments.length === 0 ? <p>Zatím bez komentářů.</p> : (
          <ul className={styles.list}>
            {thread.comments.map((comment) => <li key={comment.id}>
              <p><strong>{comment.visibility === "AGENCY_INTERNAL" ? "Interní agentura" : "Klient–agentura"}</strong>
                {" · "}{comment.actorKind === "AGENCY" ? "Agentura" : "Klient"}{" · "}
                <time dateTime={comment.createdAt}>{new Date(comment.createdAt).toLocaleString("cs-CZ")}</time></p>
              <p className={styles.body}>{comment.text}</p>
            </li>)}
          </ul>
        )}
        <nav className={styles.actions} aria-label="Stránky komentářů">
          <button type="button" className="button" disabled={page === 1 || posting} onClick={() => navigate(page - 1)}>Předchozí</button>
          <span>Strana {thread.page}</span>
          <button type="button" className="button" disabled={!thread.hasMore || posting} onClick={() => navigate(page + 1)}>Další</button>
        </nav>
      </>}
      {thread?.canWrite && <form onSubmit={submit} className={styles.form}>
        <label htmlFor={`${id}-text`}>Komentář (10–2000 znaků)</label>
        <textarea id={`${id}-text`} required maxLength={4000}
          value={text} onChange={(event) => setText(event.target.value)} disabled={posting} rows={4} />
        {thread.canUseInternal ? <label>Viditelnost
          <select value={visibility} disabled={posting} onChange={(event) => setVisibility(event.target.value as CommentVisibility)}>
            <option value="CLIENT">Klient–agentura (vidí i klient)</option>
            <option value="AGENCY_INTERNAL">Interní agentura (klient nevidí)</option>
          </select>
        </label> : <p>Viditelnost: Klient–agentura</p>}
        <button className="button button-primary" type="submit" disabled={posting || loading}>
          {posting ? "Ukládám…" : "Přidat komentář"}
        </button>
      </form>}
      {thread && !thread.canWrite && <p className="muted">Máte přístup pouze pro čtení.</p>}
    </section>
  );
}

export function CommentDisclosure({ target, targetId, label = "Komentáře" }: {
  target: CommentTarget; targetId: string; label?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className={styles.disclosure}>
    <button type="button" className="button" aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(!open)}>{label}</button>
    <div id={id}>{open && <RecordComments target={target} targetId={targetId} />}</div>
  </div>;
}
