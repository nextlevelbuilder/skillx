import { describe, expect, it } from "vitest";
import { toJsonApiNotFound } from "./api-not-found";

const html404 = () => new Response("<html>Page Not Found</html>", { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });

describe("toJsonApiNotFound", () => {
  it("turns the HTML catch-all 404 under /api/ into JSON", async () => {
    const res = toJsonApiNotFound(new Request("https://skillx.sh/api/nope"), html404());
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(((await res.json()) as { error: string }).error).toBe("not_found");
  });

  it("covers the bare /api path", () => {
    expect(toJsonApiNotFound(new Request("https://skillx.sh/api"), html404()).headers.get("Content-Type")).toContain("json");
  });

  it("leaves page 404s, API JSON 404s and successes alone", () => {
    const page = html404();
    expect(toJsonApiNotFound(new Request("https://skillx.sh/privacy"), page)).toBe(page);
    const api = Response.json({ error: "skill_not_found" }, { status: 404 });
    expect(toJsonApiNotFound(new Request("https://skillx.sh/api/skills/x"), api)).toBe(api);
    const ok = new Response("<html/>", { status: 200, headers: { "Content-Type": "text/html" } });
    expect(toJsonApiNotFound(new Request("https://skillx.sh/api/x"), ok)).toBe(ok);
  });
});
