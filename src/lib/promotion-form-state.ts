export interface PromotionPanelSelectionState {
  panelRevisionId: string;
  acknowledgeUnserviceable: boolean;
}

export function selectPromotionPanelRevision(
  current: PromotionPanelSelectionState,
  panelRevisionId: string,
): PromotionPanelSelectionState {
  if (current.panelRevisionId === panelRevisionId) return current;
  return { panelRevisionId, acknowledgeUnserviceable: false };
}