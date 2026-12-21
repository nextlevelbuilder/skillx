/**
 * Shapes a browser-side error report so it can be logged by the Worker.
 *
 * The error boundary only shows "Oops!" in production, so without a report a
 * client-only crash (hydration, a render-time throw) leaves no trace in the
 * Worker logs. Reports are untrusted input: every field is coerced to a short
 * string and unknown fields are dropped, so nothing large or structured from a
 * visitor reaches the logs.
 */

export const CLIENT_ERROR_MAX_BODY_BYTES = 8 * 1024;

const LIMITS = { message: 500, stack: 3000, url: 500, userAgent: 300, build: 100 } as const;

export type ClientErrorReport = { [K in keyof typeof LIMITS]: string };

function clip(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** Returns a sanitized report, or null when the payload carries no message. */
export function sanitizeClientErrorReport(input: unknown): ClientErrorReport | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const report = Object.fromEntries(
    Object.entries(LIMITS).map(([key, max]) => [key, clip(raw[key], max)]),
  ) as ClientErrorReport;
  return report.message ? report : null;
}

/** Builds the payload the browser sends for a caught error. */
export function buildClientErrorPayload(error: unknown, location: string, userAgent: string, build: string) {
  const err = error instanceof Error ? error : new Error(String(error));
  return sanitizeClientErrorReport({
    message: `${err.name}: ${err.message}`,
    stack: err.stack ?? "",
    url: location,
    userAgent,
    build,
  });
}
