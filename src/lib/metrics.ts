import { createHash, timingSafeEqual } from "node:crypto";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { BookCategory, BookSource } from "@/types";

/**
 * Optional Prometheus metrics. Everything here is OFF unless METRICS_TOKEN is
 * set: no registry is created, every record* call returns immediately and
 * `GET /api/metrics` answers 404. With a token, the endpoint serves the text
 * exposition format to callers presenting `Authorization: Bearer <token>`.
 *
 * Metric names and labels are a contract with the dashboards that read them
 * (see docs/architecture.md). Every metric is declared once, below. The
 * registry lives on `globalThis` because Next.js may instantiate route
 * modules, the instrumentation hook and library code more than once per
 * process; they must all share one set of counters.
 *
 * Label values are fixed enums (never ids, titles or user names) so the
 * cardinality stays tiny.
 */

export type UpstreamDependency = "mam" | "prowlarr" | "sabnzbd" | "transmission" | "hardcover";
export type UpstreamOutcome = "ok" | "client_error" | "server_error" | "timeout" | "network_error";
export type SearchOutcome = "ok" | "error" | "degraded";
export type GrabOutcome = "ok" | "duplicate" | "error";
export type SimpleOutcome = "ok" | "error";
export type LookupOutcome = "matched" | "unmatched" | "error";
export type QueueName = "copy" | "download";

const UPSTREAM_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const M4B_BUCKETS = [10, 30, 60, 120, 300, 600, 1200];

interface Metrics {
  registry: Registry;
  buildInfo: Gauge<"version">;
  searches: Counter<"source" | "outcome">;
  grabs: Counter<"source" | "kind" | "outcome">;
  downloadsCompleted: Counter<"source" | "kind">;
  m4bAssemblies: Counter<"outcome">;
  m4bAssemblyDuration: Histogram<string>;
  hardcoverLookups: Counter<"outcome">;
  mamSessionOk: Gauge<string>;
  mamSessionLastOk: Gauge<string>;
  upstreamRequests: Counter<"dependency" | "outcome">;
  upstreamRequestDuration: Histogram<"dependency">;
  queueDepth: Gauge<"queue">;
}

const shared = globalThis as { __bookgrabMetrics?: Metrics };

/** Metrics are on iff METRICS_TOKEN is set (non-empty). Read per call so tests can flip it. */
export const isMetricsEnabled = (): boolean => Boolean(process.env.METRICS_TOKEN);

/**
 * Constant-time check of an Authorization header against METRICS_TOKEN.
 * Hashing both sides first means a length mismatch leaks nothing either.
 */
export function isAuthorizedMetricsRequest(authorization: string | null): boolean {
  const token = process.env.METRICS_TOKEN;
  if (!token || !authorization) return false;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const presented = createHash("sha256").update(match[1].trim()).digest();
  const expected = createHash("sha256").update(token).digest();
  return timingSafeEqual(presented, expected);
}

function createMetrics(): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const buildInfo = new Gauge({
    name: "bookgrab_build_info",
    help: "BookGrab version (package.json); always 1.",
    labelNames: ["version"] as const,
    registers: [registry],
  });
  buildInfo.labels({ version: process.env.APP_VERSION ?? "dev" }).set(1);

  return {
    registry,
    buildInfo,
    searches: new Counter({
      name: "bookgrab_searches_total",
      help: "Search requests per backend. degraded = this backend failed but the other answered.",
      labelNames: ["source", "outcome"] as const,
      registers: [registry],
    }),
    grabs: new Counter({
      name: "bookgrab_grabs_total",
      help: "Downloads sent to Transmission (mam) or SABnzbd (usenet).",
      labelNames: ["source", "kind", "outcome"] as const,
      registers: [registry],
    }),
    downloadsCompleted: new Counter({
      name: "bookgrab_downloads_completed_total",
      help: "Finished downloads detected by the copy (mam) and post-download (usenet) pollers.",
      labelNames: ["source", "kind"] as const,
      registers: [registry],
    }),
    m4bAssemblies: new Counter({
      name: "bookgrab_m4b_assemblies_total",
      help: "Usenet audiobooks assembled into one m4b with ffmpeg.",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    m4bAssemblyDuration: new Histogram({
      name: "bookgrab_m4b_assembly_duration_seconds",
      help: "Wall-clock time of one m4b assembly (probe + ffmpeg).",
      buckets: M4B_BUCKETS,
      registers: [registry],
    }),
    hardcoverLookups: new Counter({
      name: "bookgrab_hardcover_lookups_total",
      help: "Hardcover metadata lookups for finished audiobooks.",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    mamSessionOk: new Gauge({
      name: "bookgrab_mam_session_ok",
      help: "1 when the last check/refresh of the server's MAM session succeeded, else 0.",
      registers: [registry],
    }),
    mamSessionLastOk: new Gauge({
      name: "bookgrab_mam_session_last_ok_timestamp_seconds",
      help: "Unix time of the last successful MAM session check/refresh.",
      registers: [registry],
    }),
    upstreamRequests: new Counter({
      name: "bookgrab_upstream_requests_total",
      help: "Outbound HTTP requests by dependency and outcome.",
      labelNames: ["dependency", "outcome"] as const,
      registers: [registry],
    }),
    upstreamRequestDuration: new Histogram({
      name: "bookgrab_upstream_request_duration_seconds",
      help: "Outbound HTTP request duration by dependency.",
      labelNames: ["dependency"] as const,
      buckets: UPSTREAM_BUCKETS,
      registers: [registry],
    }),
    queueDepth: new Gauge({
      name: "bookgrab_queue_depth",
      help: "Pending items in the copy (Transmission) and download (SABnzbd) queues.",
      labelNames: ["queue"] as const,
      registers: [registry],
    }),
  };
}

/** The shared registry, created on first use. `undefined` while metrics are disabled. */
function metrics(): Metrics | undefined {
  if (!isMetricsEnabled()) return undefined;
  shared.__bookgrabMetrics ??= createMetrics();
  return shared.__bookgrabMetrics;
}

/** The Prometheus registry, or `undefined` when metrics are disabled. */
export const getMetricsRegistry = (): Registry | undefined => metrics()?.registry;

/** Forget the shared registry. Tests only; production never resets. */
export function resetMetricsForTests(): void {
  delete shared.__bookgrabMetrics;
}

// ---------------------------------------------------------------------------
// Outcome classification (pure)
// ---------------------------------------------------------------------------

/** 2xx/3xx ok, 4xx client_error, 5xx server_error. `treatAsOk` for protocol handshakes (Transmission 409). */
export function classifyStatus(status: number, treatAsOk: readonly number[] = []): UpstreamOutcome {
  if (treatAsOk.includes(status)) return "ok";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "ok";
}

/** Aborts and timeouts (including undici's wrapped `fetch failed` timeouts) → timeout; anything else → network_error. */
export function classifyError(error: unknown): UpstreamOutcome {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const { name, code } = current as { name?: unknown; code?: unknown };
    if (name === "TimeoutError" || name === "AbortError") return "timeout";
    if (typeof code === "string" && /TIMEOUT|ETIMEDOUT/i.test(code)) return "timeout";
    current = (current as { cause?: unknown }).cause;
  }
  return "network_error";
}

// ---------------------------------------------------------------------------
// Recorders: every one is a no-op while metrics are disabled
// ---------------------------------------------------------------------------

export function recordUpstream(dependency: UpstreamDependency, outcome: UpstreamOutcome, seconds: number): void {
  const m = metrics();
  if (!m) return;
  m.upstreamRequests.labels({ dependency, outcome }).inc();
  m.upstreamRequestDuration.labels({ dependency }).observe(seconds);
}

export interface TimedFetchOptions {
  /** Statuses that are part of the protocol, not failures (Transmission's 409 session handshake). */
  treatAsOk?: readonly number[];
}

/**
 * `fetch` that records bookgrab_upstream_requests_total and
 * bookgrab_upstream_request_duration_seconds for the named dependency. The
 * global `fetch` is resolved at call time so tests can still stub it.
 */
export async function timedFetch(
  dependency: UpstreamDependency,
  input: string | URL | Request,
  init?: RequestInit,
  options: TimedFetchOptions = {},
): Promise<Response> {
  if (!isMetricsEnabled()) return fetch(input, init);
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  try {
    const response = await fetch(input, init);
    recordUpstream(dependency, classifyStatus(response.status, options.treatAsOk), elapsed());
    return response;
  } catch (error) {
    recordUpstream(dependency, classifyError(error), elapsed());
    throw error;
  }
}

export function recordSearch(source: BookSource, outcome: SearchOutcome): void {
  metrics()?.searches.labels({ source, outcome }).inc();
}

export function recordGrab(source: BookSource, kind: BookCategory, outcome: GrabOutcome): void {
  metrics()?.grabs.labels({ source, kind, outcome }).inc();
}

export function recordDownloadCompleted(source: BookSource, kind: BookCategory): void {
  metrics()?.downloadsCompleted.labels({ source, kind }).inc();
}

export function recordM4bAssembly(outcome: SimpleOutcome, seconds: number): void {
  const m = metrics();
  if (!m) return;
  m.m4bAssemblies.labels({ outcome }).inc();
  m.m4bAssemblyDuration.observe(seconds);
}

export function recordHardcoverLookup(outcome: LookupOutcome): void {
  metrics()?.hardcoverLookups.labels({ outcome }).inc();
}

/** Flip bookgrab_mam_session_ok; a success also stamps bookgrab_mam_session_last_ok_timestamp_seconds. */
export function recordMamSession(ok: boolean, now: number = Date.now()): void {
  const m = metrics();
  if (!m) return;
  m.mamSessionOk.set(ok ? 1 : 0);
  if (ok) m.mamSessionLastOk.set(Math.floor(now / 1000));
}

export function setQueueDepth(queue: QueueName, depth: number): void {
  metrics()?.queueDepth.labels({ queue }).set(depth);
}
