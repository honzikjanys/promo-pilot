"use client";

import { useEffect, useState, type FormEvent } from "react";
import { previewStoreCodes, type StoreCodeCandidate } from "@/lib/store-code-preview";
import { requestJson } from "@/lib/reference-data-response";
import type { StorePanel, StorePanelRevision } from "@/lib/store-panel-service";

const PANEL_PAGE_SIZE = 25;
const HISTORY_PAGE_SIZE = 5;

interface PanelPage {
  panels: StorePanel[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

interface PanelHistoryState {
  revisions: StorePanelRevision[];
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  error: string;
}

interface ChainOption {
  id: string;
  code: string;
  name: string;
}

interface Props {
  workspaceId: string;
  readOnly: boolean;
  chains: ChainOption[];
  stores: StoreCodeCandidate[];
}

async function fetchPanels(workspaceId: string, page: number, signal?: AbortSignal): Promise<PanelPage> {
  const params = new URLSearchParams({ workspaceId, page: String(page), pageSize: String(PANEL_PAGE_SIZE) });
  const request = await requestJson<{ error?: { message?: string } } & PanelPage>(() =>
    fetch(`/api/v1/panels?${params}`, { signal }));
  if (request.kind === "network-error") throw new Error("Spojení se přerušilo. Zkuste načíst panely znovu.");
  if (request.kind === "unreadable-response") throw new Error("Server vrátil nečitelnou odpověď.");
  if (!request.response.ok) throw new Error(request.body.error?.message ?? "Panely se nepodařilo načíst.");
  return request.body;
}

async function fetchPanelHistory(
  panelId: string,
  beforeRevision: number,
): Promise<{ revisions: StorePanelRevision[]; hasMore: boolean }> {
  const params = new URLSearchParams({ beforeRevision: String(beforeRevision), limit: String(HISTORY_PAGE_SIZE) });
  const request = await requestJson<{ error?: { message?: string }; revisions: StorePanelRevision[]; hasMore: boolean }>(() =>
    fetch(`/api/v1/panels/${encodeURIComponent(panelId)}/revisions?${params}`));
  if (request.kind === "network-error") throw new Error("Spojení se přerušilo. Zkuste historii načíst znovu.");
  if (request.kind === "unreadable-response") throw new Error("Server vrátil nečitelnou odpověď.");
  if (!request.response.ok) throw new Error(request.body.error?.message ?? "Historii revizí se nepodařilo načíst.");
  return request.body;
}

export function StorePanelManager({ workspaceId, readOnly, chains, stores }: Props) {
  const [panelState, setPanelState] = useState<{
    workspaceId: string;
    version: number;
    data: PanelPage | null;
    error: string;
  }>({ workspaceId: "", version: -1, data: null, error: "" });
  const [reloadVersion, setReloadVersion] = useState(0);
  const [actionError, setActionError] = useState("");
  const [pending, setPending] = useState(false);
  const [loadingMorePanels, setLoadingMorePanels] = useState(false);
  const [loadMorePanelsError, setLoadMorePanelsError] = useState("");
  const [historyByPanel, setHistoryByPanel] = useState<Record<string, PanelHistoryState>>({});
  const [chainId, setChainId] = useState(chains[0]?.id ?? "");
  const [name, setName] = useState("");
  const [codes, setCodes] = useState("");
  const [acknowledgeUnserviceable, setAcknowledgeUnserviceable] = useState(false);
  const [editingPanelId, setEditingPanelId] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoadMorePanelsError("");
    void fetchPanels(workspaceId, 1, controller.signal).then((data) => {
      setPanelState({ workspaceId, version: reloadVersion, data, error: "" });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setPanelState({
          workspaceId,
          version: reloadVersion,
          data: null,
          error: error instanceof Error ? error.message : "Panely se nepodařilo načíst.",
        });
      }
    });
    return () => controller.abort();
  }, [workspaceId, reloadVersion]);

  const loading = panelState.workspaceId !== workspaceId || panelState.version !== reloadVersion
    || (panelState.data === null && !panelState.error);
  const loadError = loading ? "" : panelState.error;
  const panels = loading || loadError ? [] : panelState.data?.panels ?? [];

  async function loadMorePanels() {
    const currentPage = panelState.data;
    if (!currentPage?.hasMore || loadingMorePanels) return;
    setLoadingMorePanels(true);
    setLoadMorePanelsError("");
    try {
      const nextPage = await fetchPanels(workspaceId, currentPage.page + 1);
      setPanelState((current) => {
        if (current.workspaceId !== workspaceId || current.version !== reloadVersion || !current.data) return current;
        return { ...current, data: { ...nextPage, panels: [...current.data.panels, ...nextPage.panels] } };
      });
    } catch (error) {
      setLoadMorePanelsError(error instanceof Error ? error.message : "Další panely se nepodařilo načíst.");
    } finally {
      setLoadingMorePanels(false);
    }
  }

  async function loadPanelHistory(panel: StorePanel, beforeRevision: number, append = false) {
    if (historyByPanel[panel.id]?.loading) return;
    setHistoryByPanel((current) => ({
      ...current,
      [panel.id]: {
        revisions: current[panel.id]?.revisions ?? [],
        hasMore: current[panel.id]?.hasMore ?? panel.revisionCount > 1,
        loaded: current[panel.id]?.loaded ?? false,
        loading: true,
        error: "",
      },
    }));
    try {
      const page = await fetchPanelHistory(panel.id, beforeRevision);
      setHistoryByPanel((current) => {
        const previous = current[panel.id];
        const revisions = append ? [...(previous?.revisions ?? []), ...page.revisions] : page.revisions;
        return {
          ...current,
          [panel.id]: {
            revisions: [...new Map(revisions.map((revision) => [revision.revisionNo, revision])).values()]
              .sort((left, right) => right.revisionNo - left.revisionNo),
            hasMore: page.hasMore,
            loaded: true,
            loading: false,
            error: "",
          },
        };
      });
    } catch (error) {
      setHistoryByPanel((current) => ({
        ...current,
        [panel.id]: {
          revisions: current[panel.id]?.revisions ?? [],
          hasMore: current[panel.id]?.hasMore ?? panel.revisionCount > 1,
          loaded: current[panel.id]?.loaded ?? false,
          loading: false,
          error: error instanceof Error ? error.message : "Historii revizí se nepodařilo načíst.",
        },
      }));
    }
  }

  const editingPanel = panels.find((panel) => panel.id === editingPanelId);
  const retainedMembers = editingPanel?.currentRevision.members.filter((member) => member.chainId !== chainId) ?? [];
  const preview = previewStoreCodes(codes, chainId, stores);
  const unserviceableMembers = [
    ...retainedMembers.filter((member) => stores.find((store) => store.id === member.storeId)?.isServiceable === false),
    ...preview.unserviceable,
  ];
  const allSelectedIds = [...retainedMembers.map((member) => member.storeId), ...preview.stores.map((store) => store.id)];
  const validSelection = allSelectedIds.length > 0 && new Set(allSelectedIds).size === allSelectedIds.length;
  const canSave = !readOnly && !pending && !loading && name.trim().length > 0 && validSelection
    && (preview.tokens.length > 0 || retainedMembers.length > 0)
    && preview.duplicates.length === 0 && preview.unknown.length === 0
    && (unserviceableMembers.length === 0 || acknowledgeUnserviceable);

  function beginEdit(panel: StorePanel) {
    const firstMember = panel.currentRevision.members[0];
    const nextChainId = firstMember?.chainId ?? chains[0]?.id ?? "";
    setEditingPanelId(panel.id);
    setName(panel.currentRevision.name);
    setChainId(nextChainId);
    setCodes(panel.currentRevision.members
      .filter((member) => member.chainId === nextChainId)
      .map((member) => member.storeCode)
      .join("\n"));
    setAcknowledgeUnserviceable(false);
    setActionError("");
  }

  function resetForm() {
    setEditingPanelId("");
    setName("");
    setCodes("");
    setAcknowledgeUnserviceable(false);
    setActionError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setPending(true);
    setActionError("");
    try {
      const request = await requestJson<{ error?: { message?: string }; panel: StorePanel }>(() => fetch(
        editingPanel ? `/api/v1/panels/${encodeURIComponent(editingPanel.id)}` : "/api/v1/panels",
        {
          method: editingPanel ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(editingPanel ? { expectedRevision: editingPanel.currentRevision.revisionNo } : { workspaceId }),
            name,
            storeIds: allSelectedIds,
            acknowledgeUnserviceable,
          }),
        },
      ));
      if (request.kind === "network-error") throw new Error("Spojení se přerušilo. Zkuste akci zopakovat.");
      if (request.kind === "unreadable-response") throw new Error("Server vrátil nečitelnou odpověď.");
      if (!request.response.ok) throw new Error(request.body.error?.message ?? "Panel se nepodařilo uložit.");
      resetForm();
      setHistoryByPanel({});
      setReloadVersion((version) => version + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Panel se nepodařilo uložit.");
      if (error instanceof Error && error.message.toLowerCase().includes("reviz")) {
        setReloadVersion((version) => version + 1);
      }
    } finally {
      setPending(false);
    }
  }

  function changeChain(nextChainId: string) {
    setChainId(nextChainId);
    setAcknowledgeUnserviceable(false);
    if (editingPanel) {
      setCodes(editingPanel.currentRevision.members
        .filter((member) => member.chainId === nextChainId)
        .map((member) => member.storeCode)
        .join("\n"));
    }
  }

  return (
    <section className="reference-section panel-section" aria-labelledby="panels-heading">
      <div className="section-heading">
        <p className="eyebrow">VERZOVANÉ VÝBĚRY</p>
        <h2 id="panels-heading">Panely prodejen</h2>
      </div>
      {loading ? (
        <p className="reference-state" role="status">Načítám panely…</p>
      ) : loadError ? (
        <div className="reference-state" role="alert">
          <p className="form-error">{loadError}</p>
          <button className="button button-secondary" type="button" onClick={() => setReloadVersion((version) => version + 1)}>Zkusit znovu</button>
        </div>
      ) : (
        <>
          {panels.length === 0 ? (
            <p className="muted">V tomto pracovním prostoru zatím nejsou žádné panely.</p>
          ) : (
            <ul className="panel-list">
              {panels.map((panel) => (
                <li className="panel-row" key={panel.id}>
                  <div className="panel-current">
                    <div className="panel-title">
                      <h3>{panel.name}</h3>
                      <span className="status status-draft">Revize {panel.currentRevision.revisionNo}</span>
                      {!readOnly && <button className="button button-secondary" type="button" onClick={() => beginEdit(panel)}>Nová revize</button>}
                    </div>
                    <ul className="panel-member-list">
                      {panel.currentRevision.members.map((member) => (
                        <li key={member.storeId}>
                          <span>
                            <code className="mono">{member.chainCode} · {member.storeCode}</code> {member.name}
                            <span className="panel-member-address">{[member.street, member.city].filter(Boolean).join(", ") || "Bez adresy"}</span>
                          </span>
                          <span className={`status ${member.isServiceable ? "status-serviceable" : "status-unserviceable"}`}>
                            {member.isServiceable ? "Servisovatelná" : "Neservisovatelná"}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <details className="panel-history" onToggle={(event) => {
                      if (event.currentTarget.open && !historyByPanel[panel.id]?.loaded) {
                        void loadPanelHistory(panel, panel.currentRevision.revisionNo);
                      }
                    }}>
                      <summary>Historie revizí ({panel.revisionCount})</summary>
                      {panel.revisionCount <= 1 ? (
                        <p className="muted">Panel zatím nemá starší revize.</p>
                      ) : (
                        <>
                          {historyByPanel[panel.id]?.loading && <p className="reference-state" role="status">Načítám starší revize…</p>}
                          {historyByPanel[panel.id]?.error && (
                            <div className="reference-state" role="alert">
                              <p className="form-error">{historyByPanel[panel.id].error}</p>
                              <button className="button button-secondary" type="button" onClick={() => void loadPanelHistory(panel, panel.currentRevision.revisionNo)}>Zkusit znovu</button>
                            </div>
                          )}
                          {historyByPanel[panel.id]?.revisions.map((revision) => (
                            <RevisionSnapshot key={revision.id} revision={revision} current={false} />
                          ))}
                          {historyByPanel[panel.id]?.hasMore && historyByPanel[panel.id]?.loaded && (
                            <button
                              className="button button-secondary"
                              type="button"
                              disabled={historyByPanel[panel.id].loading}
                              onClick={() => {
                                const revisions = historyByPanel[panel.id].revisions;
                                const beforeRevision = revisions[revisions.length - 1]?.revisionNo;
                                if (beforeRevision) void loadPanelHistory(panel, beforeRevision, true);
                              }}
                            >Načíst starší revize</button>
                          )}
                        </>
                      )}
                    </details>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {panelState.data?.hasMore && (
            <div className="panel-actions">
              <button className="button button-secondary" type="button" disabled={loadingMorePanels} onClick={() => void loadMorePanels()}>
                {loadingMorePanels ? "Načítám…" : "Načíst další panely"}
              </button>
              {loadMorePanelsError && <p className="form-error" role="alert">{loadMorePanelsError}</p>}
              {loadMorePanelsError && <button className="button button-secondary" type="button" disabled={loadingMorePanels} onClick={() => void loadMorePanels()}>Zkusit znovu</button>}
            </div>
          )}

          {!readOnly && (
            <form className="reference-form panel-form" onSubmit={submit}>
              <h3>{editingPanel ? `Nová revize panelu ${editingPanel.name}` : "Vytvořit panel"}</h3>
              <div className="form-grid">
                <label>Název panelu<input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} required /></label>
                <label>Řetězec pro vložené kódy<select value={chainId} onChange={(event) => changeChain(event.target.value)} required disabled={chains.length === 0}>
                  {chains.map((chain) => <option key={chain.id} value={chain.id}>{chain.name} ({chain.code})</option>)}
                </select></label>
                <label className="panel-codes">Kódy prodejen<textarea value={codes} onChange={(event) => setCodes(event.target.value)} rows={5} placeholder="00123, 00456; 00789" /></label>
              </div>
              {(preview.tokens.length > 0 || retainedMembers.length > 0) && (
                <div className="panel-preview" aria-live="polite">
                  <p><strong>{preview.stores.length + retainedMembers.length}</strong> prodejen v nové revizi</p>
                  {preview.duplicates.length > 0 && <p className="form-error">Duplicitní kódy: {preview.duplicates.join(", ")}</p>}
                  {preview.unknown.length > 0 && <p className="form-error">Neznámé kódy pro vybraný řetězec: {preview.unknown.join(", ")}</p>}
                  {unserviceableMembers.length > 0 && (
                    <div className="panel-warning">
                      <p>Neservisovatelné prodejny zůstávají v panelu: {unserviceableMembers.map((store) => store.storeCode).join(", ")}.</p>
                      <label className="panel-acknowledgment"><input type="checkbox" checked={acknowledgeUnserviceable} onChange={(event) => setAcknowledgeUnserviceable(event.target.checked)} /> Potvrzuji zahrnutí neservisovatelných prodejen</label>
                    </div>
                  )}
                  {retainedMembers.length > 0 && <p className="muted">Prodejny z jiných řetězců se zachovají beze změny: {retainedMembers.map((member) => `${member.chainCode} ${member.storeCode}`).join(", ")}.</p>}
                  {preview.stores.length > 0 && <ul className="preview-store-list">{preview.stores.map((store) => <li key={store.id}><code className="mono">{store.storeCode}</code> {store.name}</li>)}</ul>}
                </div>
              )}
              {actionError && <p className="form-error" role="alert">{actionError}</p>}
              <div className="panel-actions">
                <button className="button button-primary" disabled={!canSave} type="submit">
                  {pending ? "Ukládám…" : editingPanel ? `Uložit revizi ${editingPanel.currentRevision.revisionNo + 1}` : "Vytvořit panel"}
                </button>
                {editingPanel && <button className="button button-secondary" disabled={pending} type="button" onClick={resetForm}>Zrušit úpravu</button>}
                {actionError && <button className="button button-secondary" disabled={pending} type="button" onClick={() => setReloadVersion((version) => version + 1)}>Načíst aktuální revizi</button>}
              </div>
            </form>
          )}
          {readOnly && <p className="read-only-note muted">Panely můžete prohlížet, ale změny vyžadují roli zadavatele nebo správce.</p>}
        </>
      )}
    </section>
  );
}

function RevisionSnapshot({ revision, current }: { revision: StorePanelRevision; current: boolean }) {
  return (
    <div className="panel-revision">
      <h4>Revize {revision.revisionNo}{current ? " · aktuální" : ""} · {revision.name}</h4>
      <ul className="preview-store-list">
        {revision.members.map((member) => (
          <li key={member.storeId}>
            <code className="mono">{member.chainCode} · {member.storeCode}</code> {member.name}
            <span className="panel-member-address">{[member.street, member.city].filter(Boolean).join(", ") || "Bez adresy"} · {member.isServiceable ? "servisovatelná" : "neservisovatelná"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}