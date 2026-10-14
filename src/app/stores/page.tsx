import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { ReferenceDataForm } from "@/app/stores/reference-data-form";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { listWorkspaces } from "@/lib/promotion-service";
import { listChains, listStores } from "@/lib/reference-data-service";

export default async function StoresPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const workspaces = await listWorkspaces(database, session.user.id);
  const requested = (await searchParams).workspace;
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
      </div>
    </main>
  );
}