import { describe, expect, it } from "vitest";
import {
  buildClientErrorPayload,
  sanitizeClientErrorReport,
} from "~/lib/client-errors/client-error-report";

describe("sanitizeClientErrorReport", () => {
  it("drops unknown fields and clips long values", () => {
    const report = sanitizeClientErrorReport({ message: "x".repeat(900), extra: { a: 1 }, stack: 5 });
    expect(report).toEqual({ message: "x".repeat(500), stack: "", url: "", userAgent: "", build: "" });
  });

  it("refuses payloads without a message", () => {
    expect(sanitizeClientErrorReport(null)).toBeNull();
    expect(sanitizeClientErrorReport("oops")).toBeNull();
    expect(sanitizeClientErrorReport({ stack: "s" })).toBeNull();
  });
});

describe("buildClientErrorPayload", () => {
  it("names the error type and keeps location", () => {
    const p = buildClientErrorPayload(new TypeError("bad"), "https://skillx.sh/", "UA", "/assets/entry.js");
    expect(p?.message).toBe("TypeError: bad");
    expect(p?.url).toBe("https://skillx.sh/");
  });

  it("handles non-Error throws", () => {
    expect(buildClientErrorPayload("boom", "u", "ua", "b")?.message).toBe("Error: boom");
  });
});
