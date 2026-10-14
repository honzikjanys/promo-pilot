import Link from "next/link";
import { getServerSession } from "next-auth";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getPromotion } from "@/lib/promotion-service";

export default async function PromotionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const promotion = await getPromotion(database, session.user.id, id);
  if (!promotion) notFound();

  return (
    <main className="app-shell">
      <header className="topbar"><Link className="wordmark" href="/">Promo<span>Pilot</span></Link></header>
      <section className="content detail-content">
        <Link className="back-link" href={`/?workspace=${promotion.workspaceId}`}>← Zpět na workspace</Link>
        <div className="detail-heading">
          <div><p className="eyebrow">KONCEPT · REVIZE {promotion.revisionNo}</p><h1>{promotion.title}</h1></div>
          <span className="status status-draft">Koncept</span>
        </div>
        <dl className="detail-grid">
          <div><dt>Kód akce</dt><dd>{promotion.code}</dd></div>
          <div><dt>Produkt / skupina</dt><dd>{promotion.productName}</dd></div>
          <div><dt>Typ</dt><dd>{promotion.type}</dd></div>
          <div><dt>Období</dt><dd>{new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.startDate}T12:00:00`))} – {new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.endDate}T12:00:00`))}</dd></div>
          <div><dt>ID promoce</dt><dd className="mono">{promotion.id}</dd></div>
          <div><dt>ID revize</dt><dd className="mono">{promotion.revisionId}</dd></div>
        </dl>
        <section className="promotion-snapshot" aria-labelledby="snapshot-heading">
          <div className="section-heading">
            <p className="eyebrow">ZMRAZENÝ ROZSAH</p>
            <h2 id="snapshot-heading">
              {promotion.panelName
                ? `${promotion.panelName} · revize ${promotion.panelRevisionNo}`
                : "Bez panelu"}
            </h2>
            <p>{promotion.storeSnapshot.length} prodejen ve snapshotu</p>
          </div>
          {promotion.storeSnapshot.length ? (
            <ul className="promotion-snapshot-list">
              {promotion.storeSnapshot.map((store) => (
                <li key={store.storeId}>
                  <span className="promotion-snapshot-code">{store.chainCode} · {store.storeCode}</span>
                  <span className="promotion-snapshot-name">{store.name}</span>
                  <span className="mono promotion-snapshot-id">{store.storeId}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted">Tato revize nemá přiřazené prodejny.</p>}
        </section>
        <section className="questionnaire-snapshot" aria-labelledby="questionnaire-heading">
          <div className="section-heading">
            <p className="eyebrow">DOTAZNÍK REVIZE</p>
            <h2 id="questionnaire-heading">
              {promotion.questionnaireMode === "TEMPLATE"
                ? `${promotion.questionnaireTemplateName} · verze ${promotion.questionnaireVersionNo}`
                : promotion.questionnaireMode === "NONE" ? "Bez dotazníku" : "Nenakonfigurováno"}
            </h2>
            {promotion.questionnaireMode === "TEMPLATE" && promotion.questionnaireTemplateKey && (
              <p className="questionnaire-template-key">{promotion.questionnaireTemplateKey}</p>
            )}
          </div>
          {promotion.questionnaireMode === "UNCONFIGURED" ? (
            <p className="questionnaire-warning" role="status">
              Pro tento typ nebyl při vytvoření nastaven výchozí dotazník. Tento stav není potvrzením, že se akce provádí bez dotazníku.
            </p>
          ) : promotion.questionnaireMode === "NONE" ? (
            <p className="muted">Pro tuto revizi bylo výslovně zvoleno provedení bez dotazníku.</p>
          ) : promotion.questionnaireSnapshot ? (
            <div className="questionnaire-definition">
              <h3>{promotion.questionnaireSnapshot.title}</h3>
              {promotion.questionnaireSnapshot.description && <p>{promotion.questionnaireSnapshot.description}</p>}
              <ol className="questionnaire-question-list">
                {promotion.questionnaireSnapshot.questions.map((question) => (
                  <li key={question.id}>
                    <span>{question.label}</span>
                    <span className="questionnaire-question-meta">
                      {question.type}{question.required ? " · povinné" : " · nepovinné"}
                    </span>
                    {question.helpText && <small>{question.helpText}</small>}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </section>
        <p className="muted detail-note">Uložený koncept tvoří neměnný snímek revize. Změny budou v další etapě vytvářet novou revizi.</p>
      </section>
    </main>
  );
}