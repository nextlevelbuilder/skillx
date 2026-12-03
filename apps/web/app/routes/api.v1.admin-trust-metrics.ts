import type { LoaderFunctionArgs } from "react-router";
import { serveTrustMetrics } from "~/lib/trust/trust-admin-http";
import type { TrustEnv } from "~/lib/trust/trust-admin-http";

/** `GET /api/v1/admin/trust-metrics`: trust registry coverage, queue and verdict counts (admin only; `lib/trust/trust-review.ts`). */
export async function loader({ request, context }: LoaderFunctionArgs) {
  return serveTrustMetrics(request, context.cloudflare.env as TrustEnv);
}
