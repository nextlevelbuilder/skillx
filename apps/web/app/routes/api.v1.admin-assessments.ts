import type { ActionFunctionArgs } from "react-router";
import { serveRecordAssessment } from "~/lib/trust/trust-admin-http";
import type { TrustEnv } from "~/lib/trust/trust-admin-http";

/** `POST /api/v1/admin/assessments`: record a semantic (Jev) assessment result (admin only; `lib/trust/semantic-ingest.ts`). */
export async function action({ request, context }: ActionFunctionArgs) {
  return serveRecordAssessment(request, context.cloudflare.env as TrustEnv);
}
