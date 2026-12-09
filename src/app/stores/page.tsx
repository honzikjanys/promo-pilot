import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { ReferenceDataForm } from "@/app/stores/reference-data-form";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { listWorkspaces } from "@/lib/promotion-service";
import { listChains, listStores } from "@/lib/reference-data-service";
import { listAssignedCommentTargets } from "@/lib/comment-service";
import { CommentDisclosure } from "@/app/comments/record-comments";

export default async function StoresPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string; commentsPage?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const workspaces = await listWorkspaces(database, session.user.id);
  const query = await searchParams;
  const requested = query.workspace;
  const requestedCommentsPage = Number(query.commentsPage ?? 1);
  const commentsPage = Number.isSafeInteger(requestedCommentsPage) && requestedCommentsPage > 0 && requestedCommentsPage <= 10000
    ? requestedCommentsPage : 1;
  const agencyComments = await listAssignedCommentTargets(database, session.user.id, commentsPage);
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === requested) ?? workspaces[0];
  const [chains, stores] = selectedWorkspace
    ? await Promise.all([
      listChains(database, session.user.id, selectedWorkspace.id),
      listStores(database, session.user.id, selectedWorkspace.id),
    ])
    : [[], []];

  return (
    <main className="app-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <div className="account-tools">
          <span>{session.user.name ?? session.user.email}</span>
          <SignOutButton />
        </div>
      </header>
      <div className="content">
        <Link className="back-link" href={selectedWorkspace ? `/?workspace=${selectedWorkspace.id}` : "/"}>
          Zpět na přehled
        </Link>
        <section className="page-heading">
          <div><p className="eyebrow">ČÍSELNÍKY</p><h1>Řetězce a prodejny</h1></div>
        </section>
        <ReferenceDataForm
          workspaces={workspaces}
          initialWorkspaceId={selectedWorkspace?.id ?? ""}
          initialChains={chains}
          initialStores={stores}
        />
        {(agencyComments.targets.length > 0 || commentsPage > 1) && <section aria-labelledby="agency-comments-heading">
          <h2 id="agency-comments-heading">Komunikace přidělených klientů</h2>
          <p>Promoce a prodejny dostupné koordinátorovi. Tato komunikace nemění zadání.</p>
          <ul>{agencyComments.targets.map((target) => <li key={`${target.target}/${target.id}`}>
            <CommentDisclosure target={target.target} targetId={target.id} label={target.label} />
          </li>)}</ul>
          <nav aria-label="Stránky komunikace agentury">
            {commentsPage > 1 && <Link href={`/stores?commentsPage=${commentsPage - 1}`}>Předchozí</Link>}
            {" "}{agencyComments.hasMore && <Link href={`/stores?commentsPage=${commentsPage + 1}`}>Další</Link>}
          </nav>
        </section>}
      </div>
    </main>
  );
}