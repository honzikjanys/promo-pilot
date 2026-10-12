"use client";

export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="app-shell">
      <header className="topbar"><span className="wordmark">Promo<span>Pilot</span></span></header>
      <section className="content empty-state" role="alert">
        <p className="eyebrow">CHYBA NAČÍTÁNÍ</p>
        <h1>Pracovní prostor se nepodařilo načíst</h1>
        <p className="muted">Zkuste akci zopakovat. Vaše uložená data zůstávají zachována.</p>
        <button className="button button-primary" onClick={reset} type="button">Zkusit znovu</button>
      </section>
    </main>
  );
}