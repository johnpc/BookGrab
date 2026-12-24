import { describe, expect, it } from "vitest";
import { describeNonJsonResponse, isApiError, readApiResponse } from "@/lib/read-api-response";

describe("readApiResponse", () => {
  it("passes BookGrab JSON through untouched", async () => {
    const res = new Response(JSON.stringify({ books: [], hasMore: false, totalResults: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    expect(await readApiResponse(res)).toEqual({ books: [], hasMore: false, totalResults: 0 });
  });

  it("keeps the server's own error body", async () => {
    const body = { error: "MyAnonyMouse rejected the server's session token: Invalid session - IP mismatch.", code: "MAM_AUTH", hint: "h" };
    const data = await readApiResponse(new Response(JSON.stringify(body), { status: 503 }));
    expect(isApiError(data)).toBe(true);
    expect(data).toEqual(body);
  });

  it("turns a Cloudflare-style plain-text 502 into a readable ApiError", async () => {
    // This is exactly what the browser got during the Dec 2026 outage; `.json()`
    // on it is Safari's "The string did not match the expected pattern".
    const data = await readApiResponse(new Response("error code: 502", { status: 502 }));
    expect(isApiError(data)).toBe(true);
    expect(data).toMatchObject({ code: "UNREACHABLE" });
    expect((data as { error: string }).error).toBe(
      "Unexpected HTTP 502 response from the proxy in front of BookGrab (“error code: 502”).",
    );
  });

  it("strips HTML from an error page and handles an empty body", () => {
    expect(describeNonJsonResponse(504, "<html><body><h1>Gateway time-out</h1></body></html>")).toBe(
      "Unexpected HTTP 504 response from the proxy in front of BookGrab (“Gateway time-out”).",
    );
    expect(describeNonJsonResponse(200, "")).toBe("Unexpected HTTP 200 response from the server.");
  });
});
