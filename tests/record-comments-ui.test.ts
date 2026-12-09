import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommentDisclosure, RecordComments } from "@/app/comments/record-comments";

describe("record comments initial rendering", () => {
  it("renders a labeled loading state, not a success-shaped empty fallback", () => {
    const html = renderToStaticMarkup(createElement(RecordComments, { target: "promotions", targetId: "promotion" }));
    expect(html).toContain("Načítám komentáře");
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-labelledby=');
    expect(html).not.toContain("Zatím bez komentářů");
    expect(html).not.toContain("<textarea");
    expect(html).toContain("nelze měnit ani mazat");
  });
  it("loads store threads on demand with an accessible disclosure", () => {
    const html = renderToStaticMarkup(createElement(CommentDisclosure, {
      target: "stores", targetId: "store", label: "Komentáře prodejny <test>",
    }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Komentáře prodejny &lt;test&gt;");
    expect(html).not.toContain("Načítám komentáře");
  });
});
