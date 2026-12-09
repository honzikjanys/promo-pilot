import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Attachments } from "@/app/promotions/[id]/attachments";

describe("attachment section", () => {
  it("labels the revision selector and exposes the initial loading and supported-type state", () => {
    const html = renderToStaticMarkup(createElement(Attachments, {
      promotionId: "promotion", currentRevisionId: "revision-2", editable: true,
      revisions: [{ id: "revision-2", revisionNo: 2 }, { id: "revision-1", revisionNo: 1 }],
    }));
    expect(html).toContain("Přílohy");
    expect(html).toContain('for="attachment-revision"');
    expect(html).toContain("Revize 1");
    expect(html).toContain("Načítání příloh");
    expect(html).toContain("PDF, Office a ostatní typy zatím nejsou podporovány");
  });
  it("does not offer an upload before loading or when the revision is read-only", () => {
    const html = renderToStaticMarkup(createElement(Attachments, {
      promotionId: "promotion", currentRevisionId: "revision-1", editable: false,
      revisions: [{ id: "revision-1", revisionNo: 1 }],
    }));
    expect(html).toContain("V této revizi nelze přílohy měnit");
    expect(html).not.toContain('type="file"');
  });
});
