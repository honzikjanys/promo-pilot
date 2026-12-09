import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { SignOutButton } from "@/app/sign-out-button";
import { getAgencyRole } from "@/lib/agency-service";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { listAgencyIssues } from "@/lib/issue-service";
import { AgencyIssues } from "./agency-issues";

export default async function AgencyIssuesPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const role = await getAgencyRole(database, session.user.id);
  if (role === "agency_admin") redirect("/agency/admin");
  if (role !== "agency_coordinator") redirect("/");
  const initial = await listAgencyIssues(database, session.user.id).catch(() => null);
  return <main className="app-shell">
    <header className="topbar"><Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
      <div className="account-tools"><span>{session.user.name ?? session.user.email}</span><SignOutButton /></div></header>
    <div className="workspace-bar"><span className="eyebrow">AGENTURNÍ PORTÁL</span>
      <strong>Problémy</strong><Link href="/agency">Agenturní přijetí</Link><Link href="/agency/imports">Import statusů</Link></div>
    <div className="content"><AgencyIssues initial={initial} userId={session.user.id} /></div>
  </main>;
}
