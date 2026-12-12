import { describe, expect, it } from "vitest";
import { action, ErrorBoundary, loader, NotFound } from "./$";

describe("catch-all route", () => {
  it("throws a 404 so unknown paths are not soft 404s", () => {
    expect(() => loader()).toThrow(expect.objectContaining({ init: expect.objectContaining({ status: 404 }) }));
  });

  it("answers other methods with 404 too, not 405", () => {
    expect(() => action()).toThrow(expect.objectContaining({ init: expect.objectContaining({ status: 404 }) }));
  });

  const routeError = (status: number) => ({ status, statusText: "x", internal: false, data: null });
  type Props = Parameters<typeof ErrorBoundary>[0];

  it("renders the branded Not Found UI for its own 404", () => {
    const element = ErrorBoundary({ error: routeError(404) } as unknown as Props);
    expect((element as { type: unknown }).type).toBe(NotFound);
  });

  it("rethrows any other error to the parent boundary", () => {
    const boom = new Error("boom");
    expect(() => ErrorBoundary({ error: boom } as unknown as Props)).toThrow(boom);
    expect(() => ErrorBoundary({ error: routeError(500) } as unknown as Props)).toThrow();
  });
});
