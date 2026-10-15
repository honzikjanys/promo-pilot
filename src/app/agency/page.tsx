import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { AgencyPortal } from "@/app/agency/agency-portal";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getAgencyRole, listAssignedAgencyAcceptances } from "@/lib/agency-service";

export default async function AgencyPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const role = await getAgencyRole(database, session.user.id);
  if (role === "agency_admin") redirect("/agency/admin");
  if (role !== "agency_coordinator") redirect("/");
  const acceptances = await listAssignedAgencyAcceptances(database, session.user.id);
  return (
    <main className="app-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <div className="account-tools"><span>{session.user.name ?? session.user.email}</span><SignOutButton /></div>
      </header>
      <div className="workspace-bar"><span className="eyebrow">AGENTURNÍ PORTÁL</span><strong>Kontrola a přijetí revizí</strong></div>
      <div className="content"><AgencyPortal initialAcceptances={acceptances} /></div>
    </main>
  );
}