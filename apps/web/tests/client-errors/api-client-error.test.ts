import { afterEach, describe, expect, it, vi } from "vitest";
import { action } from "~/routes/api.client-error";

const call = (body: string, origin = "https://skillx.sh") =>
  action({
    request: new Request("https://skillx.sh/api/client-error", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body,
    }),
  } as never);

afterEach(() => vi.restoreAllMocks());

describe("POST /api/client-error", () => {
  it("logs a sanitized report and returns 204", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(JSON.stringify({ message: "TypeError: x", stack: "at y" }));
    expect(res.status).toBe(204);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({ event: "client_error", message: "TypeError: x" });
  });

  it("refuses a foreign origin", async () => {
    const res = await call(JSON.stringify({ message: "m" }), "https://evil.example");
    expect(res.status).toBe(403);
  });

  it("rejects bad and oversized bodies", async () => {
    expect((await call("not json")).status).toBe(400);
    expect((await call(JSON.stringify({ message: "x".repeat(9000) }))).status).toBe(413);
  });
});
