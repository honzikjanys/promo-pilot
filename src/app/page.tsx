import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { PromotionForm, type PromotionFormPanel } from "@/app/promotions/promotion-form";
import { SignOutButton } from "@/app/sign-out-button";
import { getAgencyRole } from "@/lib/agency-service";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { listPromotions, listWorkspaces } from "@/lib/promotion-service";
import {
  getEffectiveQuestionnaireMapping,
  listPublishedQuestionnaireOptions,
  promotionTypes,
} from "@/lib/questionnaire-service";
import { listStorePanels } from "@/lib/store-panel-service";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const agencyRole = await getAgencyRole(database, session.user.id);
  const workspaces = await listWorkspaces(database, session.user.id);
  if (workspaces.length === 0 && agencyRole) redirect(agencyRole === "agency_admin" ? "/agency/admin" : "/agency");
  const requested = (await searchParams).workspace;
  const workspace = workspaces.find((item) => item.id === requested) ?? workspaces[0];
  const promotions = workspace
    ? await listPromotions(database, session.user.id, workspace.id)
    : [];
  const storePanels: PromotionFormPanel[] = [];
  const questionnaireOptions = workspace
    ? await listPublishedQuestionnaireOptions(database, session.user.id, workspace.id)
    : [];
  const questionnaireMappings = workspace
    ? await Promise.all(promotionTypes.map((type) =>
      getEffectiveQuestionnaireMapping(database, session.user.id, workspace.id, type)))
    : [];
  if (workspace) {
    let page = 1;
    while (true) {
      const result = await listStorePanels(database, session.user.id, workspace.id, { page, pageSize: 100 });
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
      <header className="topbar">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <div className="account-tools">
          <span>{session.user.name ?? session.user.email}</span>
          <SignOutButton />
        </div>
      </header>
      <div className="workspace-bar">
        <span className="eyebrow">KLIENTSKÝ PROSTOR</span>
        {workspaces.length > 1 ? (
          <form action="/" method="get">
            <label className="visually-hidden" htmlFor="workspace">Vybrat pracovní prostor</label>
            <select id="workspace" name="workspace" defaultValue={workspace?.id} onChange={(event) => event.currentTarget.form?.requestSubmit()}>
              {workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </form>
        ) : <strong>{workspace?.name ?? "Bez pracovního prostoru"}</strong>}
      </div>
      <div className="content">
        {!workspace ? (
          <section className="empty-state"><h1>Nemáte přidělený pracovní prostor</h1><p>Požádejte správce klienta o přístup.</p></section>
        ) : (
          <>
            <section className="page-heading">
              <div><p className="eyebrow">PLÁNOVÁNÍ</p><h1>Promo akce</h1></div>
              <div className="heading-actions">
                {agencyRole && <Link className="back-link questionnaire-home-link" href={agencyRole === "agency_admin" ? "/agency/admin" : "/agency"}>Agenturní portál</Link>}
                <Link className="back-link questionnaire-home-link" href={`/questionnaires?workspace=${workspace.id}`}>Dotazníky</Link>
                <Link className="back-link" href={`/stores?workspace=${workspace.id}`}>Řetězce a prodejny</Link>
                <span className="count-label">{promotions.length} {promotions.length === 1 ? "koncept" : "konceptů"}</span>
              </div>
            </section>
            <section className="promotion-list" aria-label="Koncepty promo akcí">
              {promotions.length === 0 ? (
                <div className="empty-state"><h2>Zatím tu nejsou žádné koncepty</h2><p>{workspace.role === "approver" ? "V tomto pracovním prostoru zatím nejsou akce." : "Vytvořte první akci pro tento pracovní prostor."}</p></div>
              ) : promotions.map((promotion) => (
                <Link className="promotion-row" href={`/promotions/${promotion.id}`} key={promotion.id}>
                  <span className="promotion-code">{promotion.code}</span>
                  <span className="promotion-main"><strong>{promotion.title}</strong><span>{promotion.productName}</span></span>
                  <span className="promotion-type">{promotion.type}</span>
                  <span className="promotion-date">{new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.startDate}T12:00:00`))} – {new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.endDate}T12:00:00`))}</span>
                  <span className="status status-draft">Koncept</span>
                </Link>
              ))}
            </section>
            {workspace.role === "reader" || workspace.role === "approver" ? (
              <p className="muted read-only-note">V tomto pracovním prostoru máte přístup pouze pro čtení.</p>
            ) : (
              <section className="create-section">
                <div className="section-heading"><p className="eyebrow">NOVÁ AKCE</p><h2>Vytvořit koncept</h2></div>
                <PromotionForm
                  workspaceId={workspace.id}
                  storePanels={storePanels}
                  questionnaireOptions={questionnaireOptions}
                  questionnaireMappings={questionnaireMappings}
                />
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}