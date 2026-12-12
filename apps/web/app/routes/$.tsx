import { data, isRouteErrorResponse, Link } from "react-router";
import type { Route } from "./+types/$";

/**
 * Catch-all for unknown paths. The loader throws a 404 so the document status
 * matches the "Page Not Found" UI; without it the response was a soft 404 (HTTP 200)
 * that search engines index and link checkers count as a live page.
 */
export function loader(): never {
  throw data(null, { status: 404, statusText: "Not Found" });
}

/** Any other method on an unknown path is a 404 too, not React Router's 405. */
export function action(): never {
  throw data(null, { status: 404, statusText: "Not Found" });
}

export function meta() {
  return [{ title: "Page Not Found | SkillX" }, { name: "robots", content: "noindex" }];
}

export function NotFound() {
  return (
    <div className="flex min-h-[calc(100vh-14rem)] flex-col items-center justify-center px-4">
      <div className="text-center">
        <pre className="font-mono text-6xl font-bold text-sx-fg-muted">404</pre>
        <h1 className="mt-4 font-mono text-2xl font-bold text-sx-fg">
          Page Not Found
        </h1>
        <p className="mt-2 text-sx-fg-muted">
          The page you're looking for doesn't exist.
        </p>
        <Link
          to="/"
          className="mt-6 inline-block rounded-lg bg-sx-accent px-6 py-2 font-mono text-sm font-semibold text-white transition-colors hover:bg-sx-accent/90"
        >
          Back to Home
        </Link>
      </div>
    </div>
  );
}

/** Renders the branded Not Found UI for the 404 the loader throws; other errors bubble up. */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFound />;
  throw error;
}

export default NotFound;
