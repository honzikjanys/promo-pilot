export default function Loading() {
  return (
    <main className="app-shell" aria-busy="true" aria-live="polite">
      <header className="topbar"><span className="wordmark">Promo<span>Pilot</span></span></header>
      <section className="content"><p className="muted">Načítám pracovní prostor…</p></section>
    </main>
  );
}