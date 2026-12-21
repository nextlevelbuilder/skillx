/**
 * POST /api/client-error — logs a crash the browser's error boundary caught.
 * Same-origin only, body capped, always 204 so a report can never break a page.
 */

import type { ActionFunctionArgs } from "react-router";
import { crossOriginRefusal } from "~/lib/auth/same-origin";
import {
  CLIENT_ERROR_MAX_BODY_BYTES,
  sanitizeClientErrorReport,
} from "~/lib/client-errors/client-error-report";

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const refusal = crossOriginRefusal(request);
  if (refusal) return refusal;

  const text = await request.text();
  if (text.length > CLIENT_ERROR_MAX_BODY_BYTES) return new Response(null, { status: 413 });

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const report = sanitizeClientErrorReport(parsed);
  if (!report) return new Response(null, { status: 400 });

  console.error(JSON.stringify({ event: "client_error", ...report }));
  return new Response(null, { status: 204 });
}
