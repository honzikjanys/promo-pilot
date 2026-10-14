import { describe, expect, it } from "vitest";
import { requestJson } from "@/lib/reference-data-response";

describe("reference data response parsing", () => {
  it("classifies a rejected fetch as a network error", async () => {
    await expect(requestJson(() => Promise.reject(new Error("offline")))).resolves.toEqual({
      kind: "network-error",
    });
  });

  it("classifies an HTML server error as an unreadable response", async () => {
    const response = new Response("<html>Server error</html>", {
      status: 500,
      headers: { "content-type": "text/html" },
    });

    await expect(requestJson(() => Promise.resolve(response))).resolves.toMatchObject({
      kind: "unreadable-response",
      response: { status: 500 },
    });
  });
});