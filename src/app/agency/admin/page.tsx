import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { AgencyAssignments } from "@/app/agency/admin/agency-assignments";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getAgencyRole, listAgencyAssignments } from "@/lib/agency-service";

export default async function AgencyAdminPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const role = await getAgencyRole(database, session.user.id);
  if (role !== "agency_admin") redirect(role === "agency_coordinator" ? "/agency" : "/");
  const assignments = await listAgencyAssignments(database, session.user.id);
  return (
    <main className="app-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <div className="account-tools"><span>{session.user.name ?? session.user.email}</span><SignOutButton /></div>
      </header>
      <div className="workspace-bar"><span className="eyebrow">SPRÁVA AGENTURY</span><strong>Členství a přiřazení</strong></div>
      <div className="content"><AgencyAssignments initialAssignments={assignments} /></div>
    </main>
  );
}