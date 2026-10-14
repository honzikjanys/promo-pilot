import Link from "next/link";
import { getServerSession } from "next-auth";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getPromotion } from "@/lib/promotion-service";
import { getEffectiveQuestionnaireMapping, listPublishedQuestionnaireOptions, promotionTypes } from "@/lib/questionnaire-service";
import { listStorePanels } from "@/lib/store-panel-service";
import { PromotionForm, type PromotionFormPanel } from "@/app/promotions/promotion-form";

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
  const storePanels: PromotionFormPanel[] = [];
  const questionnaireOptions = promotion.workspaceRole === "reader"
    ? []
    : await listPublishedQuestionnaireOptions(database, session.user.id, promotion.workspaceId);
  const questionnaireMappings = promotion.workspaceRole === "reader"
    ? []
    : await Promise.all(promotionTypes.map((type) =>
      getEffectiveQuestionnaireMapping(database, session.user.id, promotion.workspaceId, type)));
  if (promotion.workspaceRole !== "reader") {
    let page = 1;
    while (true) {
      const result = await listStorePanels(database, session.user.id, promotion.workspaceId, { page, pageSize: 100 });
      storePanels.push(...result.panels.map((panel) => ({
        revisionId: panel.currentRevision.id,
        name: panel.currentRevision.name,
        revisionNo: panel.currentRevision.revisionNo,
        members: panel.currentRevision.members.map((member) => ({
          storeCode: member.storeCode,
          chainCode: member.chainCode,
          name: member.name,
          isServiceable: member.isServiceable,
        })),
      })));
      if (!result.hasMore) break;
      page += 1;
    }
  }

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
        {promotion.workspaceRole === "reader" ? (
          <p className="muted detail-note">V tomto pracovním prostoru máte přístup pouze pro čtení.</p>
        ) : (
          <section className="create-section">
            <div className="section-heading"><p className="eyebrow">ÚPRAVA KONCEPTU</p><h2>Nová revize</h2></div>
            <PromotionForm
              workspaceId={promotion.workspaceId}
              storePanels={storePanels}
              questionnaireOptions={questionnaireOptions}
              questionnaireMappings={questionnaireMappings}
              initialPromotion={promotion}
            />
          </section>
        )}
        <p className="muted detail-note">Každá úprava vytváří novou neměnnou revizi konceptu.</p>
      </section>
    </main>
  );
}