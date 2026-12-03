import type { LoaderFunctionArgs } from "react-router";
import { notFoundResponse } from "~/lib/releases/release-http";
import { serveReleaseRead } from "~/lib/releases/release-read";
import { loadRegistrySigner } from "~/lib/releases/sign-manifest";
import { attestationSettings, readReleaseAttestation } from "~/lib/trust/attestation-issue";
import { trustAttestationsEnabled } from "~/lib/trust/trust-admin-http";
import type { TrustEnv } from "~/lib/trust/trust-admin-http";

/**
 * `GET /api/v1/packages/@handle/slug/releases/:version/attestation`: the signed
 * `skillx.security-attestation/v1` of a public release
 * (docs/security-attestation-contract.md). 404 while `SKILLX_TRUST_ATTESTATIONS`
 * is off, for non-public releases, and wherever the release itself is 404.
 */
export async function loader({ request, params, context }: LoaderFunctionArgs) {
  const env = context.cloudflare.env as TrustEnv;
  if (!trustAttestationsEnabled(env)) return notFoundResponse();
  return serveReleaseRead(request, env, (ctx) =>
    readReleaseAttestation(ctx, params, {
      loadSigner: () => loadRegistrySigner(env),
      activeKeyId: env.SKILLX_REGISTRY_SIGNING_KEY_ID,
      ...attestationSettings(env),
    }),
  );
}
