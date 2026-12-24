import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explainSeedboxFailure, refreshMamSession } from "@/lib/mam-session";
import { searchBooks } from "@/lib/mam-api";
import { AppError } from "@/lib/api-error";

const IP_MISMATCH = {
  Success: false,
  msg: "Invalid session - IP mismatch",
  ip: "198.51.100.7",
  ASN: 33668,
  AS: "Comcast Cable Communications, LLC",
};

describe("explainSeedboxFailure", () => {
  it("explains the production failure modes and names the IP MAM saw", () => {
    expect(explainSeedboxFailure("Invalid session - IP mismatch", "198.51.100.7")).toMatch(
      /locked to a different IP.*198\.51\.100\.7.*ASN-locked session/,
    );
    expect(explainSeedboxFailure("Incorrect session type")).toMatch(/dynamic seedbox/);
    expect(explainSeedboxFailure("Invalid session - Other")).toMatch(/no longer recognises/);
    expect(explainSeedboxFailure("Invalid session - ASN mismatch", "1.2.3.4")).toMatch(/provider \(ASN\).*1\.2\.3\.4/);
    expect(explainSeedboxFailure("Completed")).toBeUndefined();
  });
});

describe("MAM session failures reach the API error", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("MAM_TOKEN", "server-token");
    vi.stubEnv("MAM_TOKEN_FILE", "");
    vi.stubEnv("TRANSMISSION_URL", "http://t.test/rpc");
    vi.stubEnv("AUDIOBOOK_DESTINATION_PATH", "/a");
    vi.stubEnv("EBOOK_DESTINATION_PATH", "/e");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fetchMock.mockReset();
  });

  it("refreshMamSession reports the reason, the hint and the IP", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(IP_MISMATCH), { status: 200 }));
    const result = await refreshMamSession();
    expect(result).toMatchObject({ success: false, message: "Invalid session - IP mismatch", ip: "198.51.100.7" });
    expect(result.hint).toContain("198.51.100.7");
  });

  it("searchBooks says WHY MAM rejected the server token", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("<html>Forbidden</html>", { status: 403 })) // search
      .mockResolvedValueOnce(new Response(JSON.stringify(IP_MISMATCH), { status: 200 })); // keepalive
    const error = await searchBooks({ query: "dune" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe("MAM_AUTH");
    expect(appError.status).toBe(503);
    expect(appError.message).toBe(
      "MyAnonyMouse rejected the server's session token: Invalid session - IP mismatch.",
    );
    expect(appError.hint).toMatch(/198\.51\.100\.7.*ASN-locked session/);
  });

  it("a user-supplied token is never refreshed and points at Settings", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 403 }));
    const error = (await searchBooks({ query: "dune", mamToken: "mine" }).catch((e: unknown) => e)) as AppError;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.message).toBe("MyAnonyMouse rejected the session token.");
    expect(error.hint).toMatch(/Check the MAM session token in Settings/);
  });
});
