/**
 * Bounds a publisher's compatibility declaration must meet before it is stored.
 *
 * `validateCompatibilityDeclaration` checks the shape every reader relies on.
 * A stored declaration is also repeated in every catalog row, llms.txt entry
 * and search projection, and its runtime keys and version ranges are written
 * into agent-facing Markdown, so the write path additionally requires:
 * - runtime keys in the runtime-id grammar (the one the read surfaces use for
 *   `?target=` and filters, so a key outside it could never be matched anyway);
 * - single-line, bounded version ranges, scopes and capability names;
 * - a bounded number of runtimes and list entries, and a bounded total size
 *   well under D1's 100 KB statement limit;
 * - no prototype-polluting keys anywhere in the value;
 * - only the documented fields (`status`, `versions`, `scopes`, `requires`,
 *   and `{capability, optional}` requirements), so no free text rides along.
 * A declaration outside any bound is refused whole (stored as NULL, `unknown`).
 */

/** Runtime identifier grammar: a lowercase slug such as `claude-code` or `agentkit`. */
export const COMPATIBILITY_RUNTIME_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Largest SKILL.md frontmatter block read for a declaration, in UTF-8 bytes. */
export const MAX_DECLARATION_FRONTMATTER_BYTES = 64 * 1024;
/** Most runtimes one declaration may name. */
export const MAX_DECLARED_RUNTIMES = 32;
/** Most `scopes` or `requires` entries per runtime. */
export const MAX_DECLARED_LIST_ENTRIES = 32;
/** Longest `versions` range, scope or capability name, in characters. */
export const MAX_DECLARED_TEXT_LENGTH = 128;
/** Largest stored declaration JSON, in characters (ASCII-only by the rules above). */
export const MAX_DECLARATION_JSON_LENGTH = 16 * 1024;

/** A version range: semver comparator characters on one line. */
const VERSION_RANGE = /^[0-9A-Za-z .+\-<>=~^*|]+$/;
/** A scope or capability name: printable ASCII on one line, no spaces. */
const NAME_TEXT = /^[\x21-\x7e]+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RUNTIME_FIELDS = new Set(["status", "versions", "scopes", "requires"]);
const REQUIREMENT_FIELDS = new Set(["capability", "optional"]);

const onlyFields = (value: object, allowed: Set<string>) => Object.keys(value).every((key) => allowed.has(key));

export function isCompatibilityRuntimeId(value: string): boolean {
  return COMPATIBILITY_RUNTIME_ID.test(value);
}

function boundedText(value: unknown, pattern: RegExp): boolean {
  return typeof value === "string" && value.length <= MAX_DECLARED_TEXT_LENGTH && pattern.test(value);
}

function boundedList(value: unknown, entryOk: (entry: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.length <= MAX_DECLARED_LIST_ENTRIES && value.every(entryOk));
}

function requirementOk(entry: unknown): boolean {
  if (typeof entry === "string") return boundedText(entry, NAME_TEXT);
  if (typeof entry !== "object" || entry === null || !onlyFields(entry, REQUIREMENT_FIELDS)) return false;
  const { capability, optional } = entry as { capability?: unknown; optional?: unknown };
  return boundedText(capability, NAME_TEXT) && (optional === undefined || typeof optional === "boolean");
}

/** True when no object anywhere in `value` carries a prototype-polluting key. */
function free(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(free);
  if (typeof value !== "object" || value === null) return true;
  return Object.keys(value).every((key) => !FORBIDDEN_KEYS.has(key) && free((value as Record<string, unknown>)[key]));
}

/**
 * True when a shape-valid declaration (a plain JSON object keyed by runtime)
 * also meets every write-path bound.
 */
export function withinDeclarationBounds(declaration: Record<string, unknown>): boolean {
  const runtimes = Object.keys(declaration);
  if (runtimes.length > MAX_DECLARED_RUNTIMES || !free(declaration)) return false;
  for (const runtime of runtimes) {
    if (!isCompatibilityRuntimeId(runtime)) return false;
    const entry = declaration[runtime] as Record<string, unknown>;
    if (!onlyFields(entry, RUNTIME_FIELDS)) return false;
    if (entry.versions !== undefined && !boundedText(entry.versions, VERSION_RANGE)) return false;
    if (!boundedList(entry.scopes, (scope) => boundedText(scope, NAME_TEXT))) return false;
    if (!boundedList(entry.requires, requirementOk)) return false;
  }
  return JSON.stringify(declaration).length <= MAX_DECLARATION_JSON_LENGTH;
}
