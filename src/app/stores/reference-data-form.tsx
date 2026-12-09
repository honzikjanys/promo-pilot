"use client";

import { CommentDisclosure } from "@/app/comments/record-comments";

import { useRef, useState, type FormEvent } from "react";
import { StorePanelManager } from "@/app/stores/store-panel-manager";
import { requestJson } from "@/lib/reference-data-response";

interface WorkspaceOption {
  id: string;
  name: string;
  role: "client_admin" | "requester" | "reader" | "approver";
}

interface Chain {
  id: string;
  code: string;
  name: string;
}

interface Store {
  id: string;
  chainId: string;
  chainCode: string;
  chainName: string;
  storeCode: string;
  name: string;
  street: string | null;
  city: string | null;
  isActive: boolean;
  isServiceable: boolean;
}

interface Props {
  workspaces: WorkspaceOption[];
  initialWorkspaceId: string;
  initialChains: Chain[];
  initialStores: Store[];
}

export function ReferenceDataForm({ workspaces, initialWorkspaceId, initialChains, initialStores }: Props) {
  const [workspaceId, setWorkspaceId] = useState(initialWorkspaceId);
  const [chains, setChains] = useState(initialChains);
  const [stores, setStores] = useState(initialStores);
  const [chainId, setChainId] = useState(initialChains[0]?.id ?? "");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [chainError, setChainError] = useState("");
  const [storeError, setStoreError] = useState("");
  const [pending, setPending] = useState(false);
  const loadController = useRef<AbortController | null>(null);

  const workspace = workspaces.find((option) => option.id === workspaceId);
  const readOnly = workspace?.role === "reader" || workspace?.role === "approver";

  async function loadReferenceData(id: string, signal?: AbortSignal) {
    if (!id) {
      setChains([]);
      setStores([]);
      setLoading(false);
      return;
    }
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const requestSignal = signal ?? controller.signal;
    try {
      const [chainRequest, storeRequest] = await Promise.all([
        requestJson<{ error?: { message?: string }; chains: Chain[] }>(() =>
          fetch(`/api/v1/chains?workspaceId=${encodeURIComponent(id)}`, { signal: requestSignal })),
        requestJson<{ error?: { message?: string }; stores: Store[] }>(() =>
          fetch(`/api/v1/stores?workspaceId=${encodeURIComponent(id)}`, { signal: requestSignal })),
      ]);
      if (requestSignal.aborted) return;
      if (chainRequest.kind === "network-error" || storeRequest.kind === "network-error") {
        throw new Error("Spojení se přerušilo. Zkuste akci zopakovat.");
      }
      if (chainRequest.kind === "unreadable-response" || storeRequest.kind === "unreadable-response") {
        throw new Error("Server vrátil nečitelnou odpověď. Zkuste akci zopakovat.");
      }
      const { response: chainResponse, body: chainResult } = chainRequest;
      const { response: storeResponse, body: storeResult } = storeRequest;
      if (!chainResponse.ok || !storeResponse.ok) {
        throw new Error(chainResult.error?.message ?? storeResult.error?.message ?? "Číselník se nepodařilo načíst.");
      }
      setLoadError("");
      setChains(chainResult.chains);
      setStores(storeResult.stores);
      setChainId((current) => chainResult.chains.some((chain: Chain) => chain.id === current)
        ? current
        : chainResult.chains[0]?.id ?? "");
    } catch (error) {
      if (!requestSignal.aborted) {
        setLoadError(error instanceof Error ? error.message : "Číselník se nepodařilo načíst.");
      }
    } finally {
      if (!requestSignal.aborted) setLoading(false);
    }
  }

  async function submitChain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setChainError("");
    const form = event.currentTarget;
    const formData = new FormData(form);
    try {
      const request = await requestJson<{ error?: { message?: string }; chain: Chain }>(() =>
        fetch("/api/v1/chains", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId,
            code: formData.get("code"),
            name: formData.get("name"),
          }),
        }));
      if (request.kind === "network-error") {
        setChainError("Spojení se přerušilo. Zkuste akci zopakovat.");
        return;
      }
      if (request.kind === "unreadable-response") {
        setChainError("Server vrátil nečitelnou odpověď. Zkuste akci zopakovat.");
        return;
      }
      const { response, body: result } = request;
      if (!response.ok) {
        setChainError(result.error?.message ?? "Řetězec se nepodařilo uložit.");
        return;
      }
      form.reset();
      setChainId(result.chain.id);
      await loadReferenceData(workspaceId);
      setChainId(result.chain.id);
    } finally {
      setPending(false);
    }
  }

  async function submitStore(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setStoreError("");
    const form = event.currentTarget;
    const formData = new FormData(form);
    try {
      const request = await requestJson<{ error?: { message?: string } }>(() =>
        fetch("/api/v1/stores", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId,
            chainId: formData.get("chainId"),
            storeCode: formData.get("storeCode"),
            name: formData.get("name"),
            street: formData.get("street"),
            city: formData.get("city"),
            isActive: formData.get("isActive") === "on",
            isServiceable: formData.get("isServiceable") === "on",
          }),
        }));
      if (request.kind === "network-error") {
        setStoreError("Spojení se přerušilo. Zkuste akci zopakovat.");
        return;
      }
      if (request.kind === "unreadable-response") {
        setStoreError("Server vrátil nečitelnou odpověď. Zkuste akci zopakovat.");
        return;
      }
      const { response, body: result } = request;
      if (!response.ok) {
        setStoreError(result.error?.message ?? "Prodejnu se nepodařilo uložit.");
        return;
      }
      form.reset();
      await loadReferenceData(workspaceId);
    } finally {
      setPending(false);
    }
  }

  if (workspaces.length === 0) {
    return <section className="empty-state"><h2>Nemáte přidělený pracovní prostor</h2><p>Požádejte správce klienta o přístup.</p></section>;
  }

  return (
    <>
      <div className="workspace-bar stores-workspace-bar">
        <label htmlFor="stores-workspace">Pracovní prostor</label>
        <select id="stores-workspace" value={workspaceId} onChange={(event) => {
          setLoading(true);
          setLoadError("");
          const nextWorkspaceId = event.target.value;
          setWorkspaceId(nextWorkspaceId);
          void loadReferenceData(nextWorkspaceId);
        }}>
          {workspaces.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
        {readOnly && <span className="muted">Pouze pro čtení</span>}
      </div>

      {loading ? (
        <p className="reference-state" role="status">Načítám řetězce a prodejny…</p>
      ) : loadError ? (
        <section className="reference-state" role="alert">
          <p className="form-error">{loadError}</p>
          <button className="button button-secondary" onClick={() => {
            setLoading(true);
            setLoadError("");
            void loadReferenceData(workspaceId);
          }} type="button">Zkusit znovu</button>
        </section>
      ) : (
        <>
          <section className="reference-section" aria-labelledby="chains-heading">
            <div className="section-heading">
              <p className="eyebrow">ŘETĚZCE</p>
              <h2 id="chains-heading">{chains.length === 0 ? "Zatím bez řetězců" : `${chains.length} ${chains.length === 1 ? "řetězec" : "řetězce"}`}</h2>
            </div>
            {chains.length > 0 && (
              <ul className="chain-list">
                {chains.map((chain) => (
                  <li key={chain.id}><code className="mono">{chain.code}</code><strong>{chain.name}</strong></li>
                ))}
              </ul>
            )}
            {!readOnly && (
              <form className="reference-form" onSubmit={submitChain}>
                <h3>Přidat řetězec</h3>
                <div className="form-grid">
                  <label>Kód řetězce<input name="code" maxLength={80} required /></label>
                  <label>Název řetězce<input name="name" maxLength={200} required /></label>
                </div>
                {chainError && <p className="form-error" role="alert">{chainError}</p>}
                <button className="button button-primary" disabled={pending} type="submit">{pending ? "Ukládám…" : "Přidat řetězec"}</button>
              </form>
            )}
          </section>

          <section className="reference-section" aria-labelledby="stores-heading">
            <div className="section-heading">
              <p className="eyebrow">PRODEJNY</p>
              <h2 id="stores-heading">{stores.length === 0 ? "Zatím bez prodejen" : `${stores.length} ${stores.length === 1 ? "prodejna" : "prodejen"}`}</h2>
            </div>
            {stores.length === 0 ? (
              <p className="muted">Po přidání řetězce zde můžete založit první prodejnu.</p>
            ) : (
              <ul className="store-list">
                {stores.map((store) => (
                  <li className="store-row" key={store.id}>
                    <div className="store-identity">
                      <span className="store-chain">{store.chainName} · <code className="mono">{store.chainCode}</code></span>
                      <strong>{store.name}</strong>
                      <span className="muted">{[store.street, store.city].filter(Boolean).join(", ") || "Bez adresy"}</span>
                    </div>
                    <code className="store-code mono">{store.storeCode}</code>
                    <div className="store-labels">
                      <span className={`status ${store.isActive ? "status-active" : "status-inactive"}`}>{store.isActive ? "Aktivní" : "Neaktivní"}</span>
                      <span className={`status ${store.isServiceable ? "status-serviceable" : "status-unserviceable"}`}>{store.isServiceable ? "Servisovatelná" : "Neservisovatelná"}</span>
                    </div>
                    <CommentDisclosure target="stores" targetId={store.id} label={`Komentáře: ${store.name}`} />
                  </li>
                ))}
              </ul>
            )}
            {!readOnly && (
              <form className="reference-form" onSubmit={submitStore}>
                <h3>Přidat prodejnu</h3>
                <div className="form-grid">
                  <label>Řetězec<select name="chainId" value={chainId} onChange={(event) => setChainId(event.target.value)} required disabled={chains.length === 0}>
                    {chains.map((chain) => <option key={chain.id} value={chain.id}>{chain.name} ({chain.code})</option>)}
                  </select></label>
                  <label>Kód prodejny<input name="storeCode" maxLength={100} required /></label>
                  <label>Název prodejny<input name="name" maxLength={200} required /></label>
                  <label>Ulice<input name="street" maxLength={300} /></label>
                  <label>Město<input name="city" maxLength={200} /></label>
                  <fieldset className="reference-options">
                    <legend>Stav prodejny</legend>
                    <label><input type="checkbox" name="isActive" defaultChecked /> Aktivní</label>
                    <label><input type="checkbox" name="isServiceable" defaultChecked /> Servisovatelná</label>
                  </fieldset>
                </div>
                {storeError && <p className="form-error" role="alert">{storeError}</p>}
                <button className="button button-primary" disabled={pending || chains.length === 0} type="submit">{pending ? "Ukládám…" : "Přidat prodejnu"}</button>
              </form>
            )}
          </section>
        </>
      )}
      {!loading && !loadError && (
        <StorePanelManager
          key={workspaceId}
          workspaceId={workspaceId}
          readOnly={readOnly}
          chains={chains}
          stores={stores}
        />
      )}
    </>
  );
}