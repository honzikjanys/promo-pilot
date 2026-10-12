"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

interface Props {
  workspaceId: string;
}

export function PromotionForm({ workspaceId }: Props) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const formData = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/v1/promotions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          code: formData.get("code"),
          title: formData.get("title"),
          productName: formData.get("productName"),
          type: formData.get("type"),
          startDate: formData.get("startDate"),
          endDate: formData.get("endDate"),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error?.message ?? "Koncept se nepodařilo uložit.");
        return;
      }
      router.push(`/promotions/${result.promotion.id}`);
      router.refresh();
    } catch {
      setError("Spojení se přerušilo. Zkontrolujte připojení a zkuste to znovu.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="promotion-form" onSubmit={submit}>
      <div className="form-grid">
        <label>Kód akce<input name="code" maxLength={80} required /></label>
        <label>Název akce<input name="title" maxLength={200} required /></label>
        <label className="form-wide">Produkt / skupina
          <input name="productName" maxLength={300} required />
        </label>
        <label>Typ akce
          <select name="type" defaultValue="CDU">
            <option value="CDU">CDU</option>
            <option value="Letakova akce">Letáková akce</option>
            <option value="Ukol">Úkol</option>
            <option value="Info o letaku">Info o letáku</option>
            <option value="Ticha promocni akce">Tichá promoční akce</option>
          </select>
        </label>
        <label>Datum od<input name="startDate" type="date" required /></label>
        <label>Datum do<input name="endDate" type="date" required /></label>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button button-primary" disabled={pending} type="submit">
        {pending ? "Ukládám…" : "Uložit koncept"}
      </button>
    </form>
  );
}