import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { RealizationSummary } from "@/app/promotions/[id]/realization-summary";
import { ObservationRowView, ObservationStatus } from "@/app/agency/imports/status-import-portal";
import { realizationMetrics } from "@/lib/realization-service";

describe("realization summary UI", () => {
  it("explains an unaccepted revision without showing metrics", () => {
    const html = renderToStaticMarkup(createElement(RealizationSummary, { summary: { accepted: false } }));
    expect(html).toContain("Metriky nelze vypočítat");
    expect(html).not.toContain("Pokrytí C / D");
  });

  it("explains an empty snapshot and renders N/A rather than 100 percent", () => {
    const html = renderToStaticMarkup(createElement(RealizationSummary, { summary: {
      accepted: true, revisionId: "test", revisionNo: 1, today: "2026-01-02", stores: [], metrics: realizationMetrics([]),
    } }));
    expect(html).toContain("Snapshot přijaté revize neobsahuje žádné prodejny");
    expect(html.match(/N\/A/g)).toHaveLength(3);
    expect(html).toContain("Opoždění ani zastaralost nelze určit");
    expect(html).toContain("plán a skutečnost návštěv ani frekvence kontroly nejsou implementovány");
    expect(html).not.toContain("100 %");
  });

  it("renders a conflicting observation as explicitly unverified", () => {
    const metrics = realizationMetrics([{ storeId: "store", storeCode: "1", chainCode: "A", name: "Store",
      status: null, revisionKnown: null, observedDate: "2026-01-01", conflict: true, metadataAmbiguous: true,
      sourceSystem: null, reasonCode: null, reasonText: null, evidenceUrl: null }]);
    const html = renderToStaticMarkup(createElement(RealizationSummary, { summary: {
      accepted: true, revisionId: "test", revisionNo: 1, today: "2026-01-02",
      stores: [{ storeId: "store", storeCode: "1", chainCode: "A", name: "Store",
        status: null, revisionKnown: null, observedDate: "2026-01-01", conflict: true, metadataAmbiguous: true,
        sourceSystem: "test", reasonCode: null, reasonText: null, evidenceUrl: null }],
      metrics,
    } }));
    expect(html).toContain("Konflikt statusů – neověřeno");
    expect(html).toContain("konflikty neověřené 1");
    expect(html).toContain("časové pásmo Europe/Prague");
    expect(html).toContain("<dd>0</dd>");
    expect(html).toContain("Více současných reportů; metadata jsou nejednoznačná");
    expect(html).not.toContain("Zdroj: test");
  });

  it("does not display an arbitrary status for a conflicting agency observation", () => {
    const html = renderToStaticMarkup(createElement(ObservationStatus, { status: null, conflict: true }));
    expect(html).toContain("Konflikt statusů – neověřeno");
    expect(html).not.toContain("OK");
  });

  it("hides candidate metadata in the current agency overview but preserves each history event", () => {
    const row = {
      id: null, promotionCode: "PROMO", storeCode: "001", revisionNo: 1, revisionKnown: true, currentScope: true,
      status: "OK", conflict: false, metadataAmbiguous: true, sourceSystem: "winner-source", sourceRecordId: "winner-id",
      observedAt: "2026-01-02T10:00:00Z", observedDate: "2026-01-02", precision: "TIMESTAMP", importedAt: "2026-01-02T11:00:00Z",
      receivedAt: "2026-01-02T11:00:00Z", committedBy: "winner-author", correctionOf: null, correctionReason: null,
      correctedBy: null, superseded: false, reasonCode: "WINNER-CODE", reasonText: "winner reason",
      evidenceUrl: "https://example.test/evidence",
    };
    const current = renderToStaticMarkup(createElement(ObservationRowView, { row, history: false }));
    expect(current).toContain("02. 01. 2026 (společné datum)");
    expect(current).toContain("metadata jsou nejednoznačná");
    for (const hidden of ["winner-source", "winner-id", "winner-author", "winner reason", "WINNER-CODE", "Otevřít důkaz", "10:00", "UUID pozorování"]) {
      expect(current).not.toContain(hidden);
    }

    const history = renderToStaticMarkup(createElement(ObservationRowView, { row, history: true }));
    expect(history).toContain("winner-source");
    expect(history).toContain("winner-id");
    expect(history).toContain("winner reason");
    expect(history).toContain("WINNER-CODE");
    expect(history).toContain("Otevřít důkaz");
    expect(history).toContain("nejde o vybraný poslední výsledek");
  });
});
