import type { LoaderFunctionArgs } from "react-router";
import { serveKitBindings } from "~/lib/releases/kit-binding-http";

/**
 * `GET /api/v1/agentkit/kit-releases/:kit/:digest/bindings`: signed kit
 * bindings of the `@agentkit/*` releases in one agentkit.best kit release,
 * for a gateway holding an entitlement lease (see `kit-binding-http.ts`).
 */
export async function loader({ request, params, context }: LoaderFunctionArgs) {
  return serveKitBindings(request, context.cloudflare.env, params);
}
