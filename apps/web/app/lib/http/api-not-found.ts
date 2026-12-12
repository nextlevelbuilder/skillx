/**
 * Unknown `/api/*` paths fall through to the page catch-all, which renders the HTML
 * Not Found page. An API client expects JSON, so the worker swaps that HTML 404 for
 * a JSON one. Responses an API route produced itself (JSON or anything not HTML)
 * pass through untouched.
 */
export function toJsonApiNotFound(request: Request, response: Response): Response {
  if (response.status !== 404) return response;
  const { pathname } = new URL(request.url);
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return response;
  if (!(response.headers.get("Content-Type") ?? "").startsWith("text/html")) return response;
  return Response.json(
    { error: "not_found", message: "No API endpoint at this path. See https://skillx.sh/llms.txt for the API." },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}
