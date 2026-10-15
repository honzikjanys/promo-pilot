"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function CancellationCommand({
  promotionId,
  revisionNo,
}: {
  promotionId: string;
  revisionNo: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const formData = new FormData(event.currentTarget);
    try {
      const response = await fetch(`/api/v1/promotions/${promotionId}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: revisionNo,
          reason: formData.get("reason"),
        }),
      });
      const result = await response.json() as { error?: { message?: string } };
      if (!response.ok) {
        setError(result.error?.message ?? "Návrh zrušení se nepodařilo vytvořit.");
        return;
      }
      setOpen(false);
      router.refresh();
    } catch {
      setError("Spojení se přerušilo. Zkontrolujte připojení a zkuste to znovu.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="cancellation-command" aria-labelledby="cancellation-heading">
      <h2 id="cancellation-heading">Zrušení akce</h2>
      {!open ? (
        <button className="button" type="button" onClick={() => setOpen(true)}>
          Navrhnout zrušení
        </button>
      ) : (
        <form className="promotion-form" onSubmit={submit}>
          <label>Důvod zrušení
            <textarea name="reason" minLength={10} maxLength={3000} required />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button button-primary" disabled={pending} type="submit">
            {pending ? "Vytvářím návrh…" : "Vytvořit návrh zrušení"}
          </button>
          <button className="button" disabled={pending} onClick={() => setOpen(false)} type="button">
            Zavřít
          </button>
        </form>
      )}
      <p className="muted">Zrušení se stane účinným až po klientském schválení a agenturním přijetí.</p>
    </section>
  );
}