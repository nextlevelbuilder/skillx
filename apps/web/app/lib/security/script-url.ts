/**
 * Detects a `javascript:` or `vbscript:` URL where a renderer or agent would follow it: a markdown
 * link or image target, a reference definition, an autolink, a URL-taking HTML or SVG attribute, or
 * a bare payload such as `javascript:alert(1)`. Prose that names the scheme ("TypeScript/JavaScript:",
 * "(javascript: protocol)" in a security checklist) is not a URL.
 *
 * The text is normalized first, the way browsers and markdown parsers read it: character
 * references decoded, control and default-ignorable characters dropped, backslash escapes removed.
 * Tabs and line breaks inside the scheme are skipped, as browsers skip them in URLs.
 *
 * Every pattern is linear: no two unbounded quantifiers can match the same characters.
 */

const NAMED_ENTITIES: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
  lpar: "(",
  rpar: ")",
  sol: "/",
};
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi;
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const BACKSLASH_ESCAPE = /\\([!-/:-@[-`{-~])/g;

function decodeEntity(match: string, dec?: string, hex?: string, name?: string): string {
  const code = dec !== undefined ? Number(dec) : hex !== undefined ? Number.parseInt(hex, 16) : undefined;
  if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  return NAMED_ENTITIES[(name ?? "").toLowerCase()] ?? match;
}

/** The text as a browser or markdown parser reads URLs in it. */
export function normalizeForUrls(content: string): string {
  return content
    .replace(ENTITY, decodeEntity)
    .replace(BACKSLASH_ESCAPE, "$1")
    .replace(IGNORABLE, "")
    .replace(CONTROL, "");
}

const SPLIT = "[\\t\\n\\r]*";
const scheme = (word: string) => word.split("").join(SPLIT) + `${SPLIT}:`;
const SCHEME = `(?:${scheme("javascript")}|${scheme("vbscript")})`;
const OPEN = String.raw`\s*(?:<\s*)?`;
const ATTRIBUTES =
  "href|src|action|formaction|xlink:href|data|poster|background|lowsrc|dynsrc|srcset|to|from|values|by|ping|cite|longdesc|manifest|icon";

const SCRIPT_URL = [
  // Link or image target: [x](javascript:...), [x]( <javascript:...>)
  new RegExp(String.raw`\]\(${OPEN}${SCHEME}`, "i"),
  // Reference definition, also inside a blockquote or list item; a label holds no bracket and at most 999 characters.
  new RegExp(String.raw`^[ \t>*+\-\d.)]*\[[^\[\]]{1,999}\]:${OPEN}${SCHEME}`, "im"),
  // Autolink or raw tag: <javascript:...>
  new RegExp(String.raw`<\s*${SCHEME}`, "i"),
  // URL-taking attribute, quoted or not.
  new RegExp(String.raw`\b(?:${ATTRIBUTES})\s*=\s*(?:["'\x60]\s*)?${SCHEME}`, "i"),
  // Bare payload: javascript:alert(1), javascript:location=..., javascript://%0a..., javascript:(...).
  // A quote or backtick after the colon is left to the positions above: prose quotes "JavaScript:".
  // Inside another URL's path (https://x/javascript:y) it is not a scheme.
  new RegExp(String.raw`(?<![\w/.%-])${SCHEME}(?=[\w$.(\[!~+\-/{])`, "i"),
];

export function hasScriptUrl(content: string): boolean {
  const text = normalizeForUrls(content);
  return SCRIPT_URL.some((pattern) => pattern.test(text));
}
