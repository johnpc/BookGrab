import { NextRequest, NextResponse } from "next/server";
import { getMetricsRegistry, isAuthorizedMetricsRequest, isMetricsEnabled } from "@/lib/metrics";
import { AppError, errorResponse } from "@/lib/api-error";

// prom-client needs the Node runtime (process metrics, perf hooks).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/metrics — Prometheus text exposition.
 *
 * Only exists when METRICS_TOKEN is set; otherwise 404 so the endpoint is
 * indistinguishable from an unknown route. Callers must present
 * `Authorization: Bearer <METRICS_TOKEN>` (constant-time compare) or get 401.
 * The token is never logged.
 */
export async function GET(request: NextRequest) {
  if (!isMetricsEnabled()) {
    return errorResponse(new AppError("NOT_FOUND", "Not found"));
  }
  if (!isAuthorizedMetricsRequest(request.headers.get("authorization"))) {
    return errorResponse(new AppError("UNAUTHORIZED", "A valid metrics bearer token is required."), "UNAUTHORIZED");
  }
  const registry = getMetricsRegistry();
  if (!registry) {
    return errorResponse(new AppError("NOT_FOUND", "Not found"));
  }
  return new NextResponse(await registry.metrics(), {
    headers: { "Content-Type": registry.contentType, "Cache-Control": "no-store" },
  });
}
