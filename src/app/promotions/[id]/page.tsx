import Link from "next/link";
import { getServerSession } from "next-auth";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getPromotion, listPromotionRevisions } from "@/lib/promotion-service";
import { getApprovalPolicyContext, getPromotionApprovalOverview } from "@/lib/approval-service";
import { getEffectiveQuestionnaireMapping, listPublishedQuestionnaireOptions, promotionTypes } from "@/lib/questionnaire-service";
import { listStorePanels } from "@/lib/store-panel-service";
import { PromotionForm, type PromotionFormPanel } from "@/app/promotions/promotion-form";
import { ApprovalWorkflowPanel } from "@/app/promotions/[id]/approval-workflow-panel";

export default async function PromotionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ historyPage?: string | string[] }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const promotion = await getPromotion(database, session.user.id, id);
  if (!promotion) notFound();
  const [approval, approvalPolicy] = await Promise.all([
    getPromotionApprovalOverview(database, session.user.id, id),
    getApprovalPolicyContext(database, session.user.id, promotion.workspaceId,
      promotion.type as (typeof promotionTypes)[number]),
  ]);
  const currentApproval = approval?.revisionId === promotion.revisionId ? approval : null;
  const approvalPending = currentApproval?.status === "IN_APPROVAL";
  const query = await searchParams;
  const requestedPage = Number(Array.isArray(query.historyPage) ? query.historyPage[0] : query.historyPage);
  const historyPageNumber = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  let revisionHistory = await listPromotionRevisions(database, session.user.id, id, {
    page: historyPageNumber,
    pageSize: 10,
  });
  if (!revisionHistory) notFound();
  const lastHistoryPage = Math.max(1, Math.ceil(revisionHistory.total / revisionHistory.pageSize));
  if (historyPageNumber > lastHistoryPage) {
    revisionHistory = await listPromotionRevisions(database, session.user.id, id, {
      page: lastHistoryPage,
      pageSize: 10,
    });
    if (!revisionHistory) notFound();
  }
  const storePanels: PromotionFormPanel[] = [];
  const canEdit = promotion.workspaceRole === "requester" || promotion.workspaceRole === "client_admin";
  const questionnaireOptions = !canEdit
    ? []
    : await listPublishedQuestionnaireOptions(database, session.user.id, promotion.workspaceId);
  const questionnaireMappings = !canEdit
    ? []
    : await Promise.all(promotionTypes.map((type) =>
      getEffectiveQuestionnaireMapping(database, session.user.id, promotion.workspaceId, type)));
  if (canEdit) {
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
          <div><p className="eyebrow">REVIZE {promotion.revisionNo}</p><h1>{promotion.title}</h1></div>
          <span className={`status ${currentApproval?.status === "APPROVED" ? "status-approved" : approvalPending ? "status-pending" : "status-draft"}`}>
            {currentApproval ? currentApproval.status === "APPROVED"
              ? "Schváleno klientem"
              : currentApproval.status === "IN_APPROVAL" ? "Čeká na klientské schválení"
                : currentApproval.status === "RETURNED" ? "Vráceno k doplnění" : "Zamítnuto"
              : "Koncept"}
          </span>
        </div>
        <dl className="detail-grid">
          <div><dt>Kód akce</dt><dd>{promotion.code}</dd></div>
          <div><dt>Produkt / skupina</dt><dd>{promotion.productName}</dd></div>
          <div><dt>Typ</dt><dd>{promotion.type}</dd></div>
          <div><dt>Období</dt><dd>{new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.startDate}T12:00:00`))} – {new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.endDate}T12:00:00`))}</dd></div>
          <div><dt>ID promoce</dt><dd className="mono">{promotion.id}</dd></div>
          <div><dt>ID revize</dt><dd className="mono">{promotion.revisionId}</dd></div>
        </dl>
        <ApprovalWorkflowPanel
          key={promotion.revisionId}
          promotionId={promotion.id}
          workspaceId={promotion.workspaceId}
          promotionType={promotion.type as (typeof promotionTypes)[number]}
          revisionId={promotion.revisionId}
          revisionNo={promotion.revisionNo}
          workspaceRole={promotion.workspaceRole}
          initialApproval={approval}
          initialPolicy={approvalPolicy}
        />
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
        <section className="promotion-history" aria-labelledby="promotion-history-heading" id="promotion-history">
          <div className="section-heading">
            <p className="eyebrow">NEMĚNNÉ REVIZE</p>
            <h2 id="promotion-history-heading">Historie konceptu</h2>
            <p>{revisionHistory.total} {revisionHistory.total === 1 || (revisionHistory.total >= 2 && revisionHistory.total <= 4) ? "revize" : "revizí"}</p>
          </div>
          {revisionHistory.revisions.length ? (
            <ol className="promotion-history-list">
              {revisionHistory.revisions.map((revision) => (
                <li key={revision.id} className="promotion-history-entry">
                  <div className="promotion-history-heading">
                    <div>
                      <h3>Revize {revision.revisionNo}</h3>
                      <p>{new Intl.DateTimeFormat("cs-CZ", { dateStyle: "medium", timeStyle: "short" }).format(revision.createdAt)}</p>
                    </div>
                    <span className={revision.id === promotion.revisionId ? "status status-draft" : "history-older-label"}>
                      {revision.id === promotion.revisionId ? "Aktuální koncept" : "Předchozí revize"}
                    </span>
                  </div>
                  <p className="promotion-history-summary">
                    <strong>{revision.title}</strong> · {revision.productName} · {revision.type} · {formatHistoryDate(revision.startDate)}–{formatHistoryDate(revision.endDate)}
                  </p>
                  <p className="mono promotion-history-id">ID revize: {revision.id}</p>
                  {revision.diff ? (
                    <>
                      {revision.diff.changes.length ? (
                        <ul className="promotion-history-changes">
                          {revision.diff.changes.map((change) => (
                            <li key={change.field}>
                              <strong>{change.label}:</strong> {formatHistoryChange(change.field, change.before)} → {formatHistoryChange(change.field, change.after)}
                            </li>
                          ))}
                        </ul>
                      ) : <p className="muted promotion-history-note">Oproti předchozí revizi se údaje nezměnily.</p>}
                      {(revision.diff.stores.addedCount > 0 || revision.diff.stores.removedCount > 0) && (
                        <div className="promotion-history-stores">
                          {revision.diff.stores.addedCount > 0 && (
                            <div>
                              <strong>Přidané prodejny: {revision.diff.stores.addedCount}</strong>
                              <ul>{revision.diff.stores.added.map((store) => (
                                <li key={`${store.chainCode}-${store.storeCode}`}>{store.chainCode} · {store.storeCode}</li>
                              ))}</ul>
                              {revision.diff.stores.addedCount > revision.diff.stores.added.length && (
                                <small>Zobrazeno {revision.diff.stores.added.length} z {revision.diff.stores.addedCount}.</small>
                              )}
                            </div>
                          )}
                          {revision.diff.stores.removedCount > 0 && (
                            <div>
                              <strong>Odebrané prodejny: {revision.diff.stores.removedCount}</strong>
                              <ul>{revision.diff.stores.removed.map((store) => (
                                <li key={`${store.chainCode}-${store.storeCode}`}>{store.chainCode} · {store.storeCode}</li>
                              ))}</ul>
                              {revision.diff.stores.removedCount > revision.diff.stores.removed.length && (
                                <small>Zobrazeno {revision.diff.stores.removed.length} z {revision.diff.stores.removedCount}.</small>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  ) : <p className="muted promotion-history-note">Počáteční revize; předchozí revize není k dispozici.</p>}
                </li>
              ))}
            </ol>
          ) : <p className="muted">Historie zatím neobsahuje revize.</p>}
          {lastHistoryPage > 1 && (
            <nav className="promotion-history-pagination" aria-label="Stránkování historie revizí">
              {revisionHistory.page > 1
                ? <Link href={`/promotions/${id}?historyPage=${revisionHistory.page - 1}#promotion-history`}>Novější revize</Link>
                : <span aria-disabled="true">Novější revize</span>}
              <span>Stránka {revisionHistory.page} z {lastHistoryPage}</span>
              {revisionHistory.hasMore
                ? <Link href={`/promotions/${id}?historyPage=${revisionHistory.page + 1}#promotion-history`}>Starší revize</Link>
                : <span aria-disabled="true">Starší revize</span>}
            </nav>
          )}
        </section>
        {!canEdit ? (
          <p className="muted detail-note">V tomto pracovním prostoru máte přístup pouze pro čtení.</p>
        ) : approvalPending ? (
          <p className="muted detail-note">Revize čeká na klientské rozhodnutí a do uzavření požadavku ji nelze upravovat.</p>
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

function formatHistoryDate(value: string): string {
  return new Intl.DateTimeFormat("cs-CZ").format(new Date(`${value}T12:00:00`));
}

function formatHistoryChange(field: string, value: string): string {
  return field === "startDate" || field === "endDate" ? formatHistoryDate(value) : value;
}