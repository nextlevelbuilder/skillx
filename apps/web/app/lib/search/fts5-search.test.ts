import { describe, expect, it } from "vitest";
import { toFts5Query } from "./fts5-search";

describe("toFts5Query", () => {
  it("keeps plain words as OR-joined prefixes", () => {
    expect(toFts5Query("ui ux")).toBe("ui* OR ux*");
  });

  it("turns punctuation inside a word into a phrase instead of gluing it", () => {
    expect(toFts5Query("playwright end-to-end testing")).toBe('playwright* OR "end to end"* OR testing*');
    expect(toFts5Query("node.js")).toBe('"node js"*');
  });

  it("keeps non-ASCII letters in any script", () => {
    expect(toFts5Query("kiểm thử")).toBe("kiểm* OR thử*");
    expect(toFts5Query("テスト 自動化")).toBe("テスト* OR 自動化*");
    expect(toFts5Query("테스트")).toBe("테스트*");
  });

  it("normalizes decomposed input and leaves non-ASCII case to the tokenizer", () => {
    expect(toFts5Query("kie\u0302\u0309m thu\u031b\u0309")).toBe("kiểm* OR thử*");
    expect(toFts5Query("İstanbul")).toBe("İstanbul*");
  });

  it("defuses FTS5 operators by lowercasing them into ordinary words", () => {
    expect(toFts5Query("search AND filter NOT slow OR NEAR")).toBe(
      "search* OR and* OR filter* OR not* OR slow* OR or* OR near*",
    );
  });

  it("drops duplicates, single ASCII characters and bare punctuation", () => {
    expect(toFts5Query("a test test - b")).toBe("test*");
    expect(toFts5Query('"*:^()')).toBe("");
    expect(toFts5Query("   ")).toBe("");
  });

  it("never lets quotes, colons or wildcards from the user through", () => {
    const out = toFts5Query('name:"deploy" yaml* (zod) ^web');
    expect(out).toBe('"name deploy"* OR yaml* OR zod* OR web*');
  });

  it("caps the number of terms", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    expect(toFts5Query(words).split(" OR ")).toHaveLength(16);
  });
});
