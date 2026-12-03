import type { LoaderFunctionArgs } from "react-router";
import { notFoundResponse } from "~/lib/releases/release-http";
import { serveReleaseRead } from "~/lib/releases/release-read";
import { loadRegistrySigner } from "~/lib/releases/sign-manifest";
import { attestationSettings, readReleaseAttestation } from "~/lib/trust/attestation-issue";

type TrustEnv = Env & Partial<Record<"SKILLX_TRUST_ATTESTATIONS" | "SKILLX_TRUST_RUBRIC_VERSION" | "SKILLX_TRUST_MIN_COMPOSITE_BP" | "SKILLX_TRUST_MIN_RATINGS" | "SKILLX_TRUST_MIN_INSTALLS" | "SKILLX_TRUST_MIN_PRIOR_RELEASES", string>>;

/** Worker var `SKILLX_TRUST_ATTESTATIONS`: the attestation endpoint answers only when it is "1" or "true" (default off). */
export function trustAttestationsEnabled(env: { SKILLX_TRUST_ATTESTATIONS?: string }): boolean {
  const value = (env.SKILLX_TRUST_ATTESTATIONS ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * `GET /api/v1/packages/@handle/slug/releases/:version/attestation`: the signed
 * `skillx.security-attestation/v1` of a public release
 * (docs/security-attestation-contract.md). 404 while the flag is off, for
 * non-public releases, and wherever the release itself is 404.
 */
export async function loader({ request, params, context }: LoaderFunctionArgs) {
  const env = context.cloudflare.env as TrustEnv;
  if (!trustAttestationsEnabled(env)) {
    return notFoundResponse();
  }
  return serveReleaseRead(request, env, (ctx) =>
    readReleaseAttestation(ctx, params, {
      loadSigner: () => loadRegistrySigner(env),
      activeKeyId: env.SKILLX_REGISTRY_SIGNING_KEY_ID,
      ...attestationSettings(env),
    }),
  );
}
