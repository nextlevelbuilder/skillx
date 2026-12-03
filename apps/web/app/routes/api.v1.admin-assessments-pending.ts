import type { LoaderFunctionArgs } from "react-router";
import { servePending } from "~/lib/trust/trust-admin-http";
import type { TrustEnv } from "~/lib/trust/trust-admin-http";

/** `GET /api/v1/admin/assessments/pending`: releases awaiting a semantic assessment (admin only). */
export async function loader({ request, context }: LoaderFunctionArgs) {
  return servePending(request, context.cloudflare.env as TrustEnv);
}
