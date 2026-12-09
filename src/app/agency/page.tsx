import Link from "next/link";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { AgencyPortal } from "@/app/agency/agency-portal";
import { SignOutButton } from "@/app/sign-out-button";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getAgencyRole, listAssignedAgencyAcceptances } from "@/lib/agency-service";
import { ExportNotFoundError, exportListInputSchema, listAgencyExportData } from "@/lib/promotion-export-service";

export default async function AgencyPage({ searchParams }: { searchParams: Promise<{ exportPage?: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const role = await getAgencyRole(database, session.user.id);
  if (role === "agency_admin") redirect("/agency/admin");
  if (role !== "agency_coordinator") redirect("/");
  const pagination = exportListInputSchema.safeParse({ page: (await searchParams).exportPage });
  const [acceptances, exportData] = await Promise.all([
    listAssignedAgencyAcceptances(database, session.user.id),
    listAgencyExportData(database, session.user.id, pagination.success ? pagination.data : {}).catch((error: unknown) => {
      if (error instanceof ExportNotFoundError) return { profiles: [], batches: [], page: 1, hasMore: false };
      throw error;
    }),
  ]);
  return (
    <main className="app-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <div className="account-tools"><span>{session.user.name ?? session.user.email}</span><SignOutButton /></div>
      </header>
      <div className="workspace-bar"><span className="eyebrow">AGENTURNÍ PORTÁL</span><strong>Kontrola a přijetí revizí</strong><Link href="/agency/imports">Import statusů</Link><Link href="/agency/issues">Problémy</Link></div>
      <div className="content"><AgencyPortal
        initialAcceptances={acceptances}
        initialExportBatches={exportData.batches}
        exportProfiles={exportData.profiles}
        exportPage={exportData.page}
        hasMoreExports={exportData.hasMore}
      /></div>
    </main>
  );
}