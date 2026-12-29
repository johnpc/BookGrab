import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyError,
  classifyStatus,
  getMetricsRegistry,
  isAuthorizedMetricsRequest,
  isMetricsEnabled,
  recordGrab,
  recordHardcoverLookup,
  recordMamSession,
  recordSearch,
  resetMetricsForTests,
  setQueueDepth,
  timedFetch,
} from "@/lib/metrics";
import { refreshMamSession } from "@/lib/mam-session";

const shared = globalThis as { __bookgrabMetrics?: unknown };

const scrape = async (): Promise<string> => (await getMetricsRegistry()!.metrics()) as string;

describe("classifyStatus / classifyError (pure)", () => {
  it("maps HTTP status ranges", () => {
    expect(classifyStatus(200)).toBe("ok");
    expect(classifyStatus(204)).toBe("ok");
    expect(classifyStatus(302)).toBe("ok");
    expect(classifyStatus(400)).toBe("client_error");
    expect(classifyStatus(403)).toBe("client_error");
    expect(classifyStatus(404)).toBe("client_error");
    expect(classifyStatus(500)).toBe("server_error");
    expect(classifyStatus(503)).toBe("server_error");
  });
  it("lets a protocol handshake status count as ok (Transmission 409)", () => {
    expect(classifyStatus(409)).toBe("client_error");
    expect(classifyStatus(409, [409])).toBe("ok");
  });
  it("classifies aborts and timeouts, including undici's wrapped ones", () => {
    expect(classifyError(new DOMException("timed out", "TimeoutError"))).toBe("timeout");
    expect(classifyError(new DOMException("aborted", "AbortError"))).toBe("timeout");
    const wrapped = new TypeError("fetch failed", { cause: Object.assign(new Error("headers"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
    expect(classifyError(wrapped)).toBe("timeout");
  });
  it("everything else is a network error", () => {
    expect(classifyError(new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }))).toBe("network_error");
    expect(classifyError(new Error("boom"))).toBe("network_error");
    expect(classifyError("string")).toBe("network_error");
    expect(classifyError(undefined)).toBe("network_error");
  });
});

describe("gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMetricsForTests();
  });

  it("is off without METRICS_TOKEN and creates no registry", async () => {
    vi.stubEnv("METRICS_TOKEN", "");
    expect(isMetricsEnabled()).toBe(false);
    recordSearch("mam", "ok");
    setQueueDepth("copy", 3);
    recordMamSession(true);
    expect(getMetricsRegistry()).toBeUndefined();
    expect(shared.__bookgrabMetrics).toBeUndefined();
  });

  it("is on with METRICS_TOKEN", () => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    expect(isMetricsEnabled()).toBe(true);
    expect(getMetricsRegistry()).toBeDefined();
  });

  it("accepts only the exact bearer token", () => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    expect(isAuthorizedMetricsRequest("Bearer s3cret")).toBe(true);
    expect(isAuthorizedMetricsRequest("bearer s3cret")).toBe(true);
    expect(isAuthorizedMetricsRequest("Bearer s3cre")).toBe(false);
    expect(isAuthorizedMetricsRequest("Bearer s3crets")).toBe(false);
    expect(isAuthorizedMetricsRequest("Bearer other-token-of-a-different-length")).toBe(false);
    expect(isAuthorizedMetricsRequest("s3cret")).toBe(false);
    expect(isAuthorizedMetricsRequest("Basic s3cret")).toBe(false);
    expect(isAuthorizedMetricsRequest(null)).toBe(false);
    expect(isAuthorizedMetricsRequest("")).toBe(false);
  });

  it("rejects everything when the token is unset, even an empty bearer", () => {
    vi.stubEnv("METRICS_TOKEN", "");
    expect(isAuthorizedMetricsRequest("Bearer ")).toBe(false);
    expect(isAuthorizedMetricsRequest(null)).toBe(false);
  });
});

describe("registry", () => {
  beforeEach(() => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    resetMetricsForTests();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMetricsForTests();
  });

  it("is a process-wide singleton on globalThis", () => {
    const first = getMetricsRegistry();
    const second = getMetricsRegistry();
    expect(first).toBe(second);
    expect(shared.__bookgrabMetrics).toBeDefined();
  });

  it("exposes build info, default process metrics and the Prometheus text content type", async () => {
    const text = await scrape();
    expect(text).toMatch(/^bookgrab_build_info\{version="[^"]+"\} 1$/m);
    expect(text).toMatch(/^process_cpu_user_seconds_total /m);
    expect(text).toMatch(/^nodejs_heap_size_total_bytes /m);
    expect(getMetricsRegistry()!.contentType).toMatch(/^text\/plain; version=0\.0\.4/);
  });

  it("declares every contract metric, with its labels and buckets, even before anything happened", async () => {
    const text = await scrape();
    for (const name of [
      "bookgrab_build_info",
      "bookgrab_searches_total",
      "bookgrab_grabs_total",
      "bookgrab_downloads_completed_total",
      "bookgrab_m4b_assemblies_total",
      "bookgrab_m4b_assembly_duration_seconds",
      "bookgrab_hardcover_lookups_total",
      "bookgrab_mam_session_ok",
      "bookgrab_mam_session_last_ok_timestamp_seconds",
      "bookgrab_upstream_requests_total",
      "bookgrab_upstream_request_duration_seconds",
      "bookgrab_queue_depth",
    ]) {
      expect(text, name).toContain(`# TYPE ${name} `);
    }
    expect(text).toContain("# TYPE bookgrab_m4b_assembly_duration_seconds histogram");
    expect(text).toMatch(/bookgrab_m4b_assembly_duration_seconds_bucket\{le="1200"\} 0/);
    expect(text).toMatch(/bookgrab_mam_session_ok 0/);
  });
});

describe("recorders", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    vi.stubGlobal("fetch", fetchMock);
    resetMetricsForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fetchMock.mockReset();
    resetMetricsForTests();
  });

  it("timedFetch records ok / client_error / server_error / timeout / network_error per dependency and returns the response", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
      .mockResolvedValueOnce(new Response("nope", { status: 403 }))
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));

    const ok = await timedFetch("mam", "http://mam.test/");
    expect(ok.status).toBe(200);
    expect((await timedFetch("mam", "http://mam.test/")).status).toBe(403);
    expect((await timedFetch("prowlarr", "http://p.test/")).status).toBe(503);
    await expect(timedFetch("sabnzbd", "http://s.test/")).rejects.toThrow("timed out");
    await expect(timedFetch("hardcover", "http://h.test/")).rejects.toThrow("fetch failed");
    expect((await timedFetch("transmission", "http://t.test/", undefined, { treatAsOk: [409] })).status).toBe(409);

    const text = await scrape();
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="mam",outcome="ok"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="mam",outcome="client_error"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="prowlarr",outcome="server_error"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="sabnzbd",outcome="timeout"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="hardcover",outcome="network_error"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_requests_total\{dependency="transmission",outcome="ok"\} 1/);
    expect(text).toMatch(/bookgrab_upstream_request_duration_seconds_count\{dependency="mam"\} 2/);
    expect(text).toMatch(/bookgrab_upstream_request_duration_seconds_bucket\{le="30",dependency="sabnzbd"\} 1/);
  });

  it("timedFetch is a plain fetch when metrics are disabled", async () => {
    vi.stubEnv("METRICS_TOKEN", "");
    fetchMock.mockResolvedValueOnce(new Response("ok", { status: 500 }));
    expect((await timedFetch("mam", "http://mam.test/")).status).toBe(500);
    expect(shared.__bookgrabMetrics).toBeUndefined();
  });

  it("business counters carry the contract labels", async () => {
    recordSearch("mam", "ok");
    recordSearch("mam", "ok");
    recordSearch("usenet", "degraded");
    recordGrab("usenet", "audiobook", "duplicate");
    recordHardcoverLookup("unmatched");
    setQueueDepth("download", 4);
    setQueueDepth("download", 2);
    const text = await scrape();
    expect(text).toMatch(/bookgrab_searches_total\{source="mam",outcome="ok"\} 2/);
    expect(text).toMatch(/bookgrab_searches_total\{source="usenet",outcome="degraded"\} 1/);
    expect(text).toMatch(/bookgrab_grabs_total\{source="usenet",kind="audiobook",outcome="duplicate"\} 1/);
    expect(text).toMatch(/bookgrab_hardcover_lookups_total\{outcome="unmatched"\} 1/);
    expect(text).toMatch(/bookgrab_queue_depth\{queue="download"\} 2/);
  });

  it("the MAM session gauge flips with each refresh of the server's own session", async () => {
    vi.stubEnv("MAM_TOKEN", "server-token");
    vi.stubEnv("MAM_TOKEN_FILE", "");
    vi.stubEnv("MAM_SEEDBOX_URL", "http://mam.test/json/dynamicSeedbox.php");

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ Success: true, msg: "No change" }), { status: 200 }));
    await refreshMamSession();
    let text = await scrape();
    expect(text).toMatch(/^bookgrab_mam_session_ok 1$/m);
    const stamp = Number(text.match(/^bookgrab_mam_session_last_ok_timestamp_seconds (\d+)$/m)?.[1]);
    expect(stamp).toBeGreaterThan(1_700_000_000);

    // IP mismatch: the thing bookgrab-watch.timer used to catch.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ Success: false, msg: "Invalid session - IP mismatch", ip: "198.51.100.7" }), { status: 200 }),
    );
    await refreshMamSession();
    text = await scrape();
    expect(text).toMatch(/^bookgrab_mam_session_ok 0$/m);
    expect(text).toMatch(new RegExp(`^bookgrab_mam_session_last_ok_timestamp_seconds ${stamp}$`, "m"));

    // MAM unreachable counts as a failed check too, and the error still propagates.
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(refreshMamSession()).rejects.toThrow("fetch failed");
    expect(await scrape()).toMatch(/^bookgrab_mam_session_ok 0$/m);

    // Back to healthy.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ Success: true, msg: "Completed" }), { status: 200 }));
    await refreshMamSession();
    expect(await scrape()).toMatch(/^bookgrab_mam_session_ok 1$/m);
  });

  it("checking a user's own token does not touch the server session gauge", async () => {
    vi.stubEnv("MAM_TOKEN", "server-token");
    vi.stubEnv("MAM_TOKEN_FILE", "");
    vi.stubEnv("MAM_SEEDBOX_URL", "http://mam.test/json/dynamicSeedbox.php");
    recordMamSession(true);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ Success: false, msg: "Invalid session" }), { status: 200 }));
    await refreshMamSession("someone-elses-token");
    expect(await scrape()).toMatch(/^bookgrab_mam_session_ok 1$/m);
  });
});
