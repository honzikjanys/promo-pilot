import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { AgencyPortal } from "@/app/agency/agency-portal";

describe("agency portal file-only handoff", () => {
  it("describes manual confirmation without presenting SalesApp as connected", () => {
    const html = renderToStaticMarkup(createElement(AgencyPortal, {
      initialAcceptances: [{
        id: "acceptance",
        workspaceId: "workspace",
        workspaceName: "Klient",
        promotionId: "promotion",
        promotionCode: "PROMO-001",
        revisionId: "revision",
        revisionNo: 1,
        revisionTitle: "Promoce",
        productName: "Produkt",
        promotionType: "Leták",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        revisionOperation: "CREATE",
        changeReason: null,
        revisionSnapshot: {},
        questionnaireSnapshot: {},
        status: "ACCEPTED",
        version: 1,
        acceptedRevisionId: "revision",
        acceptedRevisionNo: 1,
        vsEffective: null,
        stores: [],
        history: [],
      }],
      initialExportBatches: [{
        id: "batch",
        workspaceId: "workspace",
        promotionId: "promotion",
        revisionId: "revision",
        promotionCode: "PROMO-001",
        revisionNo: 1,
        profileKey: "PROMOPILOT_CANONICAL",
        profileName: "Kanonický PromoPilot",
        profileVersion: 1,
        operation: "CREATE",
        status: "UPLOAD_CONFIRMED",
        requestedBy: "coordinator",
        createdAt: new Date("2026-01-01T10:00:00Z"),
        downloadedAt: new Date("2026-01-01T10:01:00Z"),
        confirmedAt: new Date("2026-01-01T10:02:00Z"),
        confirmationNote: "Ruční potvrzení",
        confirmationReference: "IMP-1",
        filename: "promopilot_PROMO-001_r1_canonical_v1.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sha256: "a".repeat(64),
      }],
      exportProfiles: [],
      exportPage: 1,
      hasMoreExports: false,
    }));

    expect(html).toContain("Stažení není potvrzením nahrání.");
    expect(html).toContain("Ruční potvrzení v PromoPilot");
    expect(html).toContain("Ruční potvrzení je pouze tvrzení koordinátora v PromoPilot");
    expect(html).toContain("PromoPilot neověřuje stav SalesApp");
    expect(html).not.toMatch(/(?:připojen(?:o|a|é)?|connected).{0,30}SalesApp|SalesApp.{0,30}(?:připojen(?:o|a|é)?|connected)/i);
  });
});
