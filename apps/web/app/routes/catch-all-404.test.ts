import { describe, expect, it } from "vitest";
import { isRouteErrorResponse } from "react-router";
import { loader } from "./$";

describe("catch-all route", () => {
  it("throws a 404 so unknown paths are not soft 404s", () => {
    let thrown: unknown;
    try {
      loader();
    } catch (error) {
      thrown = error;
    }
    // `data(null, { status })` is a DataWithResponseInit; React Router turns it into a
    // route error response with that status for the document.
    const init = (thrown as { init?: ResponseInit }).init;
    expect(init?.status ?? (isRouteErrorResponse(thrown) ? thrown.status : undefined)).toBe(404);
  });
});
