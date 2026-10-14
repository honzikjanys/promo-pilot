import { describe, expect, it } from "vitest";
import { selectPromotionPanelRevision } from "@/lib/promotion-form-state";

describe("promotion panel selection state", () => {
  it("resets unserviceable acknowledgment when switching or clearing the panel", () => {
    const panelASelected = {
      panelRevisionId: "panel-a",
      acknowledgeUnserviceable: true,
    };

    const panelBSelected = selectPromotionPanelRevision(panelASelected, "panel-b");
    expect(panelBSelected).toEqual({
      panelRevisionId: "panel-b",
      acknowledgeUnserviceable: false,
    });

    expect(selectPromotionPanelRevision(panelBSelected, "")).toEqual({
      panelRevisionId: "",
      acknowledgeUnserviceable: false,
    });
  });
});