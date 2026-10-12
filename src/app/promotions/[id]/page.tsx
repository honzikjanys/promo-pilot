import Link from "next/link";
import { getServerSession } from "next-auth";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { database } from "@/lib/db";
import { getPromotion } from "@/lib/promotion-service";

export default async function PromotionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const promotion = await getPromotion(database, session.user.id, id);
  if (!promotion) notFound();

  return (
    <main className="app-shell">
      <header className="topbar"><Link className="wordmark" href="/">Promo<span>Pilot</span></Link></header>
      <section className="content detail-content">
        <Link className="back-link" href={`/?workspace=${promotion.workspaceId}`}>← Zpět na workspace</Link>
        <div className="detail-heading">
          <div><p className="eyebrow">KONCEPT · REVIZE {promotion.revisionNo}</p><h1>{promotion.title}</h1></div>
          <span className="status status-draft">Koncept</span>
        </div>
        <dl className="detail-grid">
          <div><dt>Kód akce</dt><dd>{promotion.code}</dd></div>
          <div><dt>Produkt / skupina</dt><dd>{promotion.productName}</dd></div>
          <div><dt>Typ</dt><dd>{promotion.type}</dd></div>
          <div><dt>Období</dt><dd>{new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.startDate}T12:00:00`))} – {new Intl.DateTimeFormat("cs-CZ").format(new Date(`${promotion.endDate}T12:00:00`))}</dd></div>
          <div><dt>ID promoce</dt><dd className="mono">{promotion.id}</dd></div>
          <div><dt>ID revize</dt><dd className="mono">{promotion.revisionId}</dd></div>
        </dl>
        <p className="muted detail-note">Uložený koncept tvoří neměnný snímek revize. Změny budou v další etapě vytvářet novou revizi.</p>
      </section>
    </main>
  );
}