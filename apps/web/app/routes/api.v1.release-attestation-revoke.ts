import type { ActionFunctionArgs } from "react-router";
import { serveRevokeAttestation } from "~/lib/trust/trust-admin-http";
import type { TrustEnv } from "~/lib/trust/trust-admin-http";

/** `POST .../releases/:version/attestation/revoke` with `{"reason":"revocation.<code>"}`: terminal trust revocation (admin only; `lib/trust/trust-review.ts`). */
export async function action({ request, params, context }: ActionFunctionArgs) {
  return serveRevokeAttestation(request, context.cloudflare.env as TrustEnv, params);
}
