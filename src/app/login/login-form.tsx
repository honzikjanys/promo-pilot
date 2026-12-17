"use client";

import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function LoginForm() {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      const result = await signIn("credentials", {
        email: form.get("email"),
        password: form.get("password"),
        redirect: false,
      });
      if (result?.error) {
        setError("E-mail nebo heslo není správné.");
        return;
      }
      router.replace("/");
      router.refresh();
    } catch {
      setError("Přihlášení se nezdařilo. Zkontrolujte připojení a zkuste to znovu.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="form-stack" method="post" onSubmit={submit}>
      <label>
        E-mail
        <input autoComplete="username" name="email" type="email" required />
      </label>
      <label>
        Heslo
        <input autoComplete="current-password" name="password" type="password" required />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button button-primary" disabled={pending} type="submit">
        {pending ? "Ověřuji…" : "Přihlásit se"}
      </button>
    </form>
  );
}