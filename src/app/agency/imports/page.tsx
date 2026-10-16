import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getAgencyRole } from "@/lib/agency-service";
import { listImportWorkspaces } from "@/lib/status-import-service";
import { StatusImportPortal } from "./status-import-portal";

export default async function StatusImportsPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  if (await getAgencyRole(database, session.user.id) !== "agency_coordinator") redirect("/agency");
  const workspaces = await listImportWorkspaces(database, session.user.id);
  return <main className="app-shell">
    <header className="topbar"><Link className="wordmark" href="/">Promo<span>Pilot</span></Link><Link href="/agency">Agenturní portál</Link></header>
    <div className="content"><div className="page-heading"><h1>Import statusů</h1></div><StatusImportPortal workspaces={workspaces} /></div>
  </main>;
}