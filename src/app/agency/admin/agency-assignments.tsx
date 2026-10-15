"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AgencyAssignment } from "@/lib/agency-service";

export function AgencyAssignments({ initialAssignments }: { initialAssignments: AgencyAssignment[] }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function addCoordinator(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    setPending(true);
    setError(null);
    setSuccess(null);
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/v1/agency/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: form.get("email"), workspaceSlug: form.get("workspaceSlug") }),
      });
      const payload = await response.json() as { error?: { message?: string } };
      if (!response.ok) throw new Error(payload.error?.message ?? "Přiřazení se nepodařilo uložit.");
      formElement.reset();
      setSuccess("Koordinátor byl přidán nebo přiřazení již existuje.");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Přiřazení se nepodařilo uložit.");
    } finally {
      setPending(false);
    }
  }

  async function removeAssignment(assignmentId: string) {
    setPending(true);
    setError(null);
    setSuccess(null);
    try {
      const response = await fetch(`/api/v1/agency/assignments/${assignmentId}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Přiřazení se nepodařilo odebrat.");
      setSuccess("Přiřazení bylo odebráno.");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Přiřazení se nepodařilo odebrat.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="agency-admin" aria-labelledby="agency-admin-heading">
      <div className="page-heading"><div><p className="eyebrow">AGENCY_ADMIN</p><h1 id="agency-admin-heading">Přiřazení koordinátorů</h1></div><span className="count-label">{initialAssignments.length} přiřazení</span></div>
      <p className="agency-admin-note">Správce agentury tímto nezískává přístup k obsahu klientských prostorů. Koordinátor uvidí pouze výslovně přiřazené prostory. Účet musí existovat; pozvánky ani založení účtu zde nejsou dostupné.</p>
      {error && <p className="form-error" role="alert">{error} <button className="text-button" type="button" onClick={() => router.refresh()}>Obnovit</button></p>}
      {success && <p className="form-success" role="status">{success}</p>}
      <form className="agency-assignment-form" onSubmit={addCoordinator}>
        <label>E-mail existujícího uživatele<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
        <label>Slug pracovního prostoru<input name="workspaceSlug" required maxLength={120} /></label>
        <button className="button button-primary" type="submit" disabled={pending}>{pending ? "Ukládám…" : "Přiřadit koordinátora"}</button>
      </form>
      {initialAssignments.length === 0 ? (
        <div className="empty-state"><h2>Zatím nejsou vytvořena žádná přiřazení</h2><p>Přiřazením vznikne členství koordinátora, nikoli členství klientského workspace.</p></div>
      ) : (
        <ul className="agency-assignment-list">
          {initialAssignments.map((assignment) => <li key={assignment.id}>
            <div><strong>{assignment.coordinatorName}</strong><span>{assignment.coordinatorEmail}</span></div>
            <div><strong>{assignment.workspaceName}</strong><span>{assignment.workspaceSlug}</span></div>
            <button className="button-danger" type="button" disabled={pending} onClick={() => removeAssignment(assignment.id)}>Odebrat přiřazení</button>
          </li>)}
        </ul>
      )}
    </section>
  );
}