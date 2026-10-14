import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { QuestionnaireLibrary } from "@/app/questionnaires/questionnaire-library";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { listWorkspaces } from "@/lib/promotion-service";
import { getEffectiveQuestionnaireMapping, listQuestionnaires, promotionTypes } from "@/lib/questionnaire-service";
import type { EffectiveQuestionnaireMapping } from "@/lib/questionnaire-service";
import { database } from "@/lib/db";

export default async function QuestionnairesPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const workspaces = await listWorkspaces(database, session.user.id);
  const requested = (await searchParams).workspace;
  const workspace = workspaces.find((item) => item.id === requested) ?? workspaces[0];
  let initialMappings: EffectiveQuestionnaireMapping[] = [];
  let mappingOptions: Array<{
    templateId: string;
    templateName: string;
    templateKey: string;
    templateScope: "AGENCY" | "WORKSPACE";
    versionId: string;
    versionNo: number;
  }> = [];
  if (workspace) {
    const [mappings, templates] = await Promise.all([
      Promise.all(promotionTypes.map((promotionType) =>
        getEffectiveQuestionnaireMapping(database, session.user.id, workspace.id, promotionType))),
      listQuestionnaires(database, session.user.id, workspace.id),
    ]);
    initialMappings = mappings;
    mappingOptions = templates.flatMap((template) => template.versions
      .filter((version) => version.status === "PUBLISHED")
      .map((version) => ({
        templateId: template.id,
        templateName: template.name,
        templateKey: template.key,
        templateScope: template.scope,
        versionId: version.id,
        versionNo: version.versionNo,
      })));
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
      <div className="content questionnaire-page">
        <Link className="back-link" href={workspace ? `/?workspace=${workspace.id}` : "/"}>Zpět na přehled</Link>
        <section className="page-heading">
          <div><p className="eyebrow">KNIHOVNA · {workspace?.name ?? "PRACOVNÍ PROSTOR"}</p><h1>Dotazníky</h1></div>
          {workspace && <Link className="back-link questionnaire-promotions-link" href={`/?workspace=${workspace.id}`}>Promo akce</Link>}
        </section>
        {!workspace ? (
          <section className="empty-state"><h2>Nemáte přidělený pracovní prostor</h2><p>Požádejte správce klienta o přístup.</p></section>
        ) : (
          <QuestionnaireLibrary
            key={workspace.id}
            workspaceId={workspace.id}
            workspaceRole={workspace.role}
            initialMappings={initialMappings}
            mappingOptions={mappingOptions}
          />
        )}
      </div>
    </main>
  );
}