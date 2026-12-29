import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/metrics/route";
import { recordSearch, resetMetricsForTests } from "@/lib/metrics";

const request = (authorization?: string) =>
  new NextRequest("http://bookgrab.test/api/metrics", {
    headers: authorization === undefined ? {} : { authorization },
  });

describe("GET /api/metrics", () => {
  beforeEach(() => resetMetricsForTests());
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMetricsForTests();
  });

  it("is 404 when METRICS_TOKEN is unset, token or not", async () => {
    vi.stubEnv("METRICS_TOKEN", "");
    const anonymous = await GET(request());
    expect(anonymous.status).toBe(404);
    expect(await anonymous.json()).toEqual({ error: "Not found", code: "NOT_FOUND" });
    expect((await GET(request("Bearer anything"))).status).toBe(404);
  });

  it("is 401 with a missing or wrong bearer token and never echoes the token", async () => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    for (const header of [undefined, "", "Bearer wrong", "Bearer s3cret-but-longer", "Basic s3cret", "s3cret"]) {
      const response = await GET(request(header));
      expect(response.status, String(header)).toBe(401);
      const body = (await response.json()) as { error: string; code: string };
      expect(body.code).toBe("UNAUTHORIZED");
      expect(JSON.stringify(body)).not.toContain("s3cret");
    }
  });

  it("serves the Prometheus text exposition with the right token", async () => {
    vi.stubEnv("METRICS_TOKEN", "s3cret");
    recordSearch("mam", "ok");
    const response = await GET(request("Bearer s3cret"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toMatch(/^bookgrab_build_info\{version="[^"]+"\} 1$/m);
    expect(text).toMatch(/^bookgrab_searches_total\{source="mam",outcome="ok"\} 1$/m);
    expect(text).toMatch(/^process_cpu_user_seconds_total /m);
  });
});
