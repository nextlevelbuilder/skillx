import { describe, expect, it } from "vitest";
import { hasScriptUrl } from "./script-url";

describe("hasScriptUrl", () => {
  it.each([
    "[x](javascript:alert(1))",
    "[x](  <javascript:alert(1)>)",
    "![img](JavaScript:alert(1))",
    "[x](javascript\\:alert(1))",
    "[ref]: javascript:alert(1)",
    "> [ref]: javascript:alert(1)",
    "- [ref]: javascript:alert(1)",
    "[multi\nline]: javascript:alert(1)",
    "<javascript:alert(1)>",
    '<a href="javascript:alert(1)">x</a>',
    "<a href = javascript:alert(1)>x</a>",
    "<a href='java\tscript:alert(1)'>x</a>",
    '<a href="javascript&#58;alert(1)">x</a>',
    '<a href="javascript&#58alert(1)">x</a>',
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="java&Tab;script:alert(1)">x</a>',
    '<a href="&#1;javascript:location=1">x</a>',
    '<a href="&#32;javascript:alert(1)">x</a>',
    '<a href="\x01javascript:alert(1)">x</a>',
    "<iframe src=jav\u00ADascript&colon;alert(1)></iframe>",
    '<svg><set attributeName="href" to="javascript:alert(1)"/></svg>',
    '<svg><animate attributeName="href" values="javascript:alert(1)"/></svg>',
    '<a href="vbscript:msgbox(1)">x</a>',
    "Run javascript:alert(document.cookie) in the console",
    "javascript:location='https://evil.example'",
    "javascript:alert`1`",
    "javascript:(()=>fetch('/x'))()",
    "javascript://%0aalert(1)",
    '```html\n<a href="javascript:void(0)">x</a>\n```',
  ])("flags %j", (content) => {
    expect(hasScriptUrl(content)).toBe(true);
  });

  it.each([
    "**TypeScript/JavaScript:**\n- Jest, Vitest",
    "- [ ] `<a href={userInput}>` without protocol validation (javascript: protocol)",
    "JavaScript: describe('x', () => {})",
    'Languages: "TypeScript/JavaScript:" and Python.',
    "Block the javascript: scheme in user links.",
    "[docs](https://example.com/javascript:guide)",
  ])("ignores prose %j", (content) => {
    expect(hasScriptUrl(content)).toBe(false);
  });

  it.each([
    ["link target", "](", " "],
    ["reference definition", "[a]:", " "],
    ["attribute", "href=", " "],
    ["autolink", "<", " "],
    ["scheme letters", "j", "\t"],
    ["reference labels", "", "\n[x"],
    ["unclosed labels", "", "\n[" + "x".repeat(998)],
  ])("scans 1 MB of adversarial %s input in linear time", (_name, prefix, filler) => {
    const content = (prefix + filler.repeat(Math.ceil(1_000_000 / filler.length))).slice(0, 1_000_000);
    const started = performance.now();
    expect(hasScriptUrl(content)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
