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
import { CancellationCommand } from "@/app/promotions/[id]/cancellation-command";
import { getRealizationSummary } from "@/lib/realization-service";
import { RealizationSummary } from "@/app/promotions/[id]/realization-summary";
import { Attachments } from "@/app/promotions/[id]/attachments";
import { listIssueCandidates, listIssues } from "@/lib/issue-service";
import { IssuePanel, type IssueInitialData } from "@/app/promotions/[id]/issue-panel";
import { RecordComments } from "@/app/comments/record-comments";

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
  const realization = await getRealizationSummary(database, session.user.id, id);
  if (!realization) notFound();
  const canEdit = promotion.workspaceRole === "requester" || promotion.workspaceRole === "client_admin";
  let issueData: IssueInitialData | null = null;
  const [candidateResult, issueResult] = await Promise.allSettled([
    listIssueCandidates(database, session.user.id, id),
    listIssues(database, session.user.id, id),
  ]);
  if (issueResult.status === "fulfilled") {
    const issues = issueResult.value;
    issueData = {
      candidates: candidateResult.status === "fulfilled" ? candidateResult.value.candidates : null,
      candidatePage: candidateResult.status === "fulfilled" ? candidateResult.value.page : 1,
      candidatesHasMore: candidateResult.status === "fulfilled" && candidateResult.value.hasMore,
      issues: issues.issues.map(({ issueId, observationId, status, version, observedDate, storeCode, chainCode, storeName }) =>
        ({ issueId, observationId, status, version, observedDate, storeCode, chainCode, storeName })),
      hasMore: issues.hasMore,
    };
  }
  const [approval, approvalPolicy] = await Promise.all([
    getPromotionApprovalOverview(database, session.user.id, id),
    getApprovalPolicyContext(database, session.user.id, promotion.workspaceId,
      promotion.type as (typeof promotionTypes)[number]),
  ]);
  const currentApproval = approval?.revisionId === promotion.revisionId ? approval : null;
  const approvalPending = approval?.status === "IN_APPROVAL";
  const currentIsEffective = promotion.acceptedRevisionId === promotion.revisionId;
  const currentAgencyOpen = promotion.currentAgencyStatus === "NOT_SENT"
    || promotion.currentAgencyStatus === "RECEIVED"
    || promotion.currentAgencyStatus === "NEEDS_INFORMATION";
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
  const returnedCancellationDraft = promotion.revisionOperation === "CANCEL"
    && approval?.status === "RETURNED"
    && revisionHistory.revisions.some((revision) => revision.id === approval.revisionId
      && revision.revisionOperation === "CANCEL"
      && revision.revisionNo === promotion.revisionNo - 1);
  const cancellationWorkflowClosed = currentApproval?.status === "RETURNED"
    || currentApproval?.status === "REJECTED"
    || promotion.currentAgencyStatus === "DECLINED"
    || returnedCancellationDraft;
  const cancellationCommandAvailable = canEdit && !approvalPending && !currentAgencyOpen
    && Boolean(promotion.acceptedRevisionId)
    && promotion.acceptedRevisionOperation !== "CANCEL"
    && (promotion.revisionOperation !== "CANCEL" || cancellationWorkflowClosed);
  const storePanels: PromotionFormPanel[] = [];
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
          <span className={`status ${currentIsEffective ? "status-approved" : approvalPending || currentAgencyOpen ? "status-pending" : "status-draft"}`}>
            {promotion.acceptedRevisionOperation === "CANCEL" && currentIsEffective ? "Zrušeno"
              : promotion.currentAgencyStatus === "NEEDS_INFORMATION" ? "Agentura žádá doplnění"
                : promotion.currentAgencyStatus === "DECLINED" ? "Agentura odmítla návrh"
                  : promotion.currentAgencyStatus === "RECEIVED" ? "Kontroluje agentura"
                    : promotion.currentAgencyStatus === "NOT_SENT" ? "Čeká na převzetí agenturou"
              : currentApproval ? currentApproval.status === "APPROVED"
              ? currentIsEffective ? "Účinná přijatá revize" : "Čeká na přijetí agenturou"
              : currentApproval.status === "IN_APPROVAL" ? "Čeká na klientské schválení"
                : currentApproval.status === "RETURNED" ? "Vráceno k doplnění" : "Zamítnuto"
              : "Koncept"}
          </span>
        </div>
        <dl className="detail-grid">
          <div><dt>Kód akce</dt><dd>{promotion.code}</dd></div>
          <div><dt>Produkt / skupina</dt><dd>{promotion.productName}</dd></div>
          <div><dt>Typ</dt><dd>{promotion.type}</dd></div>
          <div><dt>Operace revize</dt><dd>{operationLabel(promotion.revisionOperation)}</dd></div>
          {promotion.changeReason && <div><dt>Důvod revize</dt><dd>{promotion.changeReason}</dd></div>}
          <div><dt>Období</dt><dd>{new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.startDate}T12:00:00`))} – {new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.endDate}T12:00:00`))}</dd></div>
          <div><dt>ID promoce</dt><dd className="mono">{promotion.id}</dd></div>
          <div><dt>ID revize</dt><dd className="mono">{promotion.revisionId}</dd></div>
        </dl>
        {promotion.vsEffective && (
          <section className="promotion-effective-diff" aria-labelledby="effective-diff-heading">
            <p className="eyebrow">SROVNÁNÍ NÁVRHU</p>
            <h2 id="effective-diff-heading">Aktuální kandidát oproti účinné revizi {promotion.vsEffective.revisionNo}</h2>
            {promotion.vsEffective.diff.changes.length ? (
              <ul>
                {promotion.vsEffective.diff.changes.map((change) => (
                  <li key={change.field}>
                    <strong>{change.label}:</strong> {formatHistoryChange(change.field, change.before)} → {formatHistoryChange(change.field, change.after)}
                  </li>
                ))}
              </ul>
            ) : <p className="muted">Základní údaje, operace, důvod, panel a dotazník se nezměnily.</p>}
            {(promotion.vsEffective.diff.stores.addedCount > 0 || promotion.vsEffective.diff.stores.removedCount > 0) ? (
              <div className="promotion-history-stores">
                {promotion.vsEffective.diff.stores.addedCount > 0 && (
                  <div>
                    <strong>Přidané prodejny: {promotion.vsEffective.diff.stores.addedCount}</strong>
                    <ul>{promotion.vsEffective.diff.stores.added.map((store) => (
                      <li key={`${store.chainCode}-${store.storeCode}`}>{store.chainCode} · {store.storeCode}</li>
                    ))}</ul>
                  </div>
                )}
                {promotion.vsEffective.diff.stores.removedCount > 0 && (
                  <div>
                    <strong>Odebrané prodejny: {promotion.vsEffective.diff.stores.removedCount}</strong>
                    <ul>{promotion.vsEffective.diff.stores.removed.map((store) => (
                      <li key={`${store.chainCode}-${store.storeCode}`}>{store.chainCode} · {store.storeCode}</li>
                    ))}</ul>
                  </div>
                )}
              </div>
            ) : <p className="muted">Rozsah prodejen se nezměnil.</p>}
          </section>
        )}
        <section className="effective-promotion" aria-labelledby="effective-heading">
          <p className="eyebrow">ÚČINNÝ STAV</p>
          <h2 id="effective-heading">
            {promotion.acceptedRevisionId
              ? promotion.acceptedRevisionOperation === "CANCEL" ? "Akce je zrušena" : promotion.acceptedRevisionTitle
              : "Zatím není agenturou přijata žádná revize"}
          </h2>
          {promotion.acceptedRevisionId ? (
            <>
              <p>
                {operationLabel(promotion.acceptedRevisionOperation!)} · revize {promotion.acceptedRevisionNo} · ID {promotion.acceptedRevisionId}
                {promotion.acceptedRevisionOperation === "CANCEL" ? " · zrušení přijato agenturou" : " · agenturou přijaté zadání"}
              </p>
              <dl className="detail-grid">
                {promotion.acceptedProductName && <div><dt>Účinný produkt / skupina</dt><dd>{promotion.acceptedProductName}</dd></div>}
                {promotion.acceptedStartDate && promotion.acceptedEndDate && (
                  <div><dt>Účinné období</dt><dd>{formatHistoryDate(promotion.acceptedStartDate)}–{formatHistoryDate(promotion.acceptedEndDate)}</dd></div>
                )}
              </dl>
              <details>
                <summary>Účinný rozsah prodejen ({promotion.acceptedStoreSnapshot.length})</summary>
                {promotion.acceptedStoreSnapshot.length ? (
                  <ul>{promotion.acceptedStoreSnapshot.map((store) => (
                    <li key={`${store.chainCode}-${store.storeCode}`}>
                      <strong>{store.chainCode} · {store.storeCode}</strong> · {store.name}
                    </li>
                  ))}</ul>
                ) : <p className="muted">Účinná revize nemá přiřazené prodejny.</p>}
              </details>
            </>
          ) : <p className="muted">Nové zadání se stane účinným až po klientském schválení a agenturním přijetí.</p>}
          {!currentIsEffective && promotion.acceptedRevisionId && (
            <p className="muted">Aktuální {operationLabel(promotion.revisionOperation).toLowerCase()} revize je pouze návrh. Dosavadní účinná revize zůstává v platnosti, dokud agentura nepřijme přesně tuto novou revizi.</p>
          )}
          {!currentIsEffective && promotion.currentAgencyStatus === "NEEDS_INFORMATION" && (
            <p>Agentura žádá doplnění této kandidátní revize. Účinné zadání se nemění.</p>
          )}
          {!currentIsEffective && promotion.currentAgencyStatus === "DECLINED" && (
            <p>Agentura tento návrh odmítla. Účinná accepted revize zůstává beze změny.</p>
          )}
          {promotion.acceptedChangeReason && <p>Důvod účinného požadavku: {promotion.acceptedChangeReason}</p>}
        </section>
        <RealizationSummary summary={realization} />
        <IssuePanel promotionId={id} canWrite={canEdit} initialData={issueData} />
        <RecordComments target="promotions" targetId={id} />
        <Attachments
          key={`attachments-${promotion.revisionId}`}
          promotionId={promotion.id}
          currentRevisionId={promotion.revisionId}
          revisions={Array.from(new Map([
            [promotion.revisionId, { id: promotion.revisionId, revisionNo: promotion.revisionNo }],
            ...(promotion.acceptedRevisionId && promotion.acceptedRevisionNo !== null
              ? [[promotion.acceptedRevisionId, { id: promotion.acceptedRevisionId, revisionNo: promotion.acceptedRevisionNo }] as const] : []),
            ...revisionHistory.revisions.map((revision) => [revision.id, { id: revision.id, revisionNo: revision.revisionNo }] as const),
          ]).values())}
          editable={canEdit && !currentApproval && !approvalPending && !currentAgencyOpen && promotion.revisionOperation !== "CANCEL"}
        />
        <ApprovalWorkflowPanel
          key={`approval-${promotion.revisionId}`}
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
                      <h3>Revize {revision.revisionNo} · {operationLabel(revision.revisionOperation)}</h3>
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
                  {revision.changeReason && <p className="promotion-history-reason"><strong>Důvod:</strong> {revision.changeReason}</p>}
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
        ) : currentAgencyOpen ? (
          <p className="muted detail-note">Revize čeká na dokončení otevřeného požadavku agentury. Novou změnu lze navrhnout až po jeho přijetí nebo odmítnutí.</p>
        ) : approvalPending ? (
          <p className="muted detail-note">Revize čeká na klientské rozhodnutí a do uzavření požadavku ji nelze upravovat.</p>
        ) : promotion.revisionOperation === "CANCEL" ? cancellationCommandAvailable ? (
          <CancellationCommand promotionId={promotion.id} revisionNo={promotion.revisionNo} />
        ) : (
          <p className="muted detail-note">
            {promotion.acceptedRevisionId === promotion.revisionId
              && promotion.acceptedRevisionOperation === "CANCEL"
              ? "Akce je zrušena. Zrušení přijala agentura."
              : "Návrh zrušení je samostatná neměnná revize. Zrušení se stane účinným až po klientském schválení a agenturním přijetí."}
          </p>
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
            {cancellationCommandAvailable && (
              <CancellationCommand promotionId={promotion.id} revisionNo={promotion.revisionNo} />
            )}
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
  if (field === "operation") {
    return operationLabel(value as "CREATE" | "CHANGE" | "CANCEL");
  }
  return field === "startDate" || field === "endDate" ? formatHistoryDate(value) : value;
}

function operationLabel(operation: "CREATE" | "CHANGE" | "CANCEL"): string {
  return operation === "CREATE" ? "Vytvoření" : operation === "CHANGE" ? "Změna" : "Zrušení";
}