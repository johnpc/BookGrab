import { NextResponse } from "next/server";
import type { ApiError, ApiErrorCode } from "@/types";

/** Error that already knows which HTTP status and machine code it maps to. */
export class AppError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly hint?: string;

  constructor(
    code: ApiErrorCode,
    message: string,
    options: { status?: number; hint?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.status = options.status ?? defaultStatus(code);
    this.hint = options.hint;
  }
}

/**
 * Upstream failures are 503, never 502/504: Cloudflare (which fronts the
 * production deployment) replaces an origin 502/504 with its own plain-text
 * "error code: 502" page, so the JSON error body never reached the browser
 * and the UI showed a JSON parse error instead of the real reason.
 */
function defaultStatus(code: ApiErrorCode): number {
  switch (code) {
    case "BAD_REQUEST":
      return 400;
    case "MAM_NOT_CONFIGURED":
    case "MAM_AUTH":
    case "MAM_UPSTREAM":
    case "TRANSMISSION_UPSTREAM":
    case "USENET_NOT_CONFIGURED":
    case "USENET_UPSTREAM":
    case "SABNZBD_UPSTREAM":
      return 503;
    case "UNREACHABLE":
      // Client-side only; never produced by a route.
      return 503;
    case "INTERNAL":
      return 500;
    case "NOT_FOUND":
      return 404;
    case "UNAUTHORIZED":
      return 401;
  }
}

export function toAppError(error: unknown, fallback: ApiErrorCode = "INTERNAL"): AppError {
  if (error instanceof AppError) return error;
  const message = error instanceof Error ? error.message : "Unexpected error";
  return new AppError(fallback, message, { cause: error });
}

export function errorResponse(error: unknown, fallback: ApiErrorCode = "INTERNAL") {
  const appError = toAppError(error, fallback);
  const body: ApiError = {
    error: appError.message,
    code: appError.code,
    ...(appError.hint ? { hint: appError.hint } : {}),
  };
  return NextResponse.json(body, { status: appError.status });
}
