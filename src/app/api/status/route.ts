import { NextResponse } from "next/server";
import { getLastKeepalive } from "@/lib/mam-session";
import { getMamToken } from "@/lib/mam-token";
import { getOptionalEnvVariable, getProwlarrConfig, getSabnzbdConfig } from "@/lib/env";
import { getCopyStatus } from "@/lib/copy-completed";
import { canFinalizeM4b, getDownloadsStatus } from "@/lib/post-download";
import type { StatusResponse } from "@/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/status — readiness probe and configuration summary.
 * Never includes secrets.
 */
export async function GET() {
  const body: StatusResponse = {
    ok: true,
    version: process.env.APP_VERSION ?? "dev",
    mamTokenConfigured: Boolean(getMamToken()),
    transmissionConfigured: Boolean(getOptionalEnvVariable("TRANSMISSION_URL")),
    usenetConfigured: Boolean(getProwlarrConfig()),
    sabnzbdConfigured: Boolean(getSabnzbdConfig()),
    finalizeM4b: await canFinalizeM4b(),
    keepalive: getLastKeepalive(),
    copy: await getCopyStatus(),
    downloads: await getDownloadsStatus(),
  };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
