import { getServerSession } from "next-auth";
import Link from "next/link";
import { redirect } from "next/navigation";
import { LoginForm } from "@/app/login/login-form";
import { authOptions } from "@/lib/auth";

export default async function LoginPage() {
  if (await getServerSession(authOptions)) redirect("/");
  return (
    <main className="login-page">
      <section className="login-panel" aria-labelledby="login-title">
        <Link className="wordmark" href="/">Promo<span>Pilot</span></Link>
        <p className="eyebrow">PRACOVNÍ PROSTORY PRO PROMO AKCE</p>
        <h1 id="login-title">Přihlášení</h1>
        <p className="muted">Použijte přidělený účet svého klientského prostoru.</p>
        <LoginForm />
      </section>
    </main>
  );
}