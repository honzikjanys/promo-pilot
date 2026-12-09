import type { getRealizationSummary } from "@/lib/realization-service";
import { BUSINESS_TIME_ZONE } from "@/lib/status-import-contract";
import styles from "./realization-summary.module.css";

type Summary = NonNullable<Awaited<ReturnType<typeof getRealizationSummary>>>;
const percent = (value: number | null) => value === null ? "N/A" : `${new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 1 }).format(value)} %`;
const date = (value: string) => value.split("-").reverse().join(". ");

export function RealizationSummary({ summary }: { summary: Summary }) {
  return <section className={styles.section} aria-labelledby="realization-heading">
    <h2 id="realization-heading">Souhrn realizace</h2>
    {!summary.accepted ? <p>Žádná revize zatím nebyla přijata agenturou. Metriky nelze vypočítat.</p> : <>
      <p>Účinná revize {summary.revisionNo} · k {date(summary.today)} (časové pásmo {BUSINESS_TIME_ZONE}). Procenta jsou zaokrouhlena na jedno desetinné místo; neúplný výsledek se zobrazuje nejvýše jako 99,9 %.</p>
      <p>Schválené výjimky nejsou v současné evidenci podporovány: A = 0, D = N. Importované NOT_APPLICABLE je neověřené a není schválenou výjimkou ani platným reportem.</p>
      <p>Opoždění ani zastaralost nelze určit: plán a skutečnost návštěv ani frekvence kontroly nejsou implementovány.</p>
      <dl className={styles.metrics}>
        <div><dt>Prodejny N / výjimky A / očekáváno D</dt><dd>{summary.metrics.n} / {summary.metrics.a} / {summary.metrics.d}</dd></div>
        <div><dt>Platné reporty C</dt><dd>{summary.metrics.c}</dd></div>
        <div><dt>Pokrytí C / D</dt><dd>{percent(summary.metrics.coverage)}</dd></div>
        <div><dt>OK / C</dt><dd>{percent(summary.metrics.okOfCovered)}</dd></div>
        <div><dt>OK / D</dt><dd>{percent(summary.metrics.okOfExpected)}</dd></div>
      </dl>
      <p>Poslední stavy (včetně neověřené revize): OK {summary.metrics.counts.OK}, PARTIAL {summary.metrics.counts.PARTIAL}, ISSUE {summary.metrics.counts.ISSUE}, UNKNOWN {summary.metrics.counts.UNKNOWN}, NOT_APPLICABLE {summary.metrics.counts.NOT_APPLICABLE}, bez reportu {summary.metrics.counts.absent}, konflikty neověřené {summary.metrics.counts.conflict}. Neověřená revize výsledku: {summary.metrics.counts.unverifiedRevision}; tyto záznamy nejsou v C ani OK.</p>
      {summary.stores.length === 0 ? <p>Snapshot přijaté revize neobsahuje žádné prodejny.</p> : <ul className={styles.stores}>
        {summary.stores.map((store) => <li key={store.storeId}>
          <strong>{store.chainCode} · {store.storeCode} · {store.name}</strong>
          <p>{store.conflict ? "Konflikt statusů – neověřeno" : store.status ?? "Bez reportu"}{store.status === "NOT_APPLICABLE" && " – neověřeno, není schválená výjimka"}{store.status && !store.revisionKnown && " – revize výsledku neověřena"}</p>
          {store.observedDate && <p>Datum kontroly: {date(store.observedDate)}{!store.metadataAmbiguous && store.sourceSystem && ` · Zdroj: ${store.sourceSystem}`}</p>}
          {store.metadataAmbiguous && <p>Více současných reportů; metadata jsou nejednoznačná.</p>}
          {!store.metadataAmbiguous && (store.reasonCode || store.reasonText) && <p>Důvod: {store.reasonCode} {store.reasonText}</p>}
          {!store.metadataAmbiguous && store.evidenceUrl && <a href={store.evidenceUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Otevřít důkaz (nové okno)</a>}
        </li>)}
      </ul>}
    </>}
  </section>;
}
