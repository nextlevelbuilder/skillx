/**
 * BOM-marked UTF-16 and UTF-32 detection and strict decoding for the release scan.
 */

/** Strictly decodes BOM-marked UTF-16 to a string without its BOM, or null when malformed. */
function decodeUtf16(bytes: Uint8Array, order: "le" | "be"): string | null {
  if (bytes.length % 2 !== 0) return null;
  const body = bytes.slice(2);
  if (order === "be") {
    for (let i = 0; i < body.length; i += 2) [body[i], body[i + 1]] = [body[i + 1], body[i]];
  }
  try {
    const text = new TextDecoder("utf-16le", { fatal: true }).decode(body);
    // workerd does not throw on a lone surrogate even with `fatal`.
    return (text as string & { isWellFormed(): boolean }).isWellFormed() ? text : null;
  } catch {
    return null;
  }
}

export type WideBom = "utf16le" | "utf16be" | "utf32le" | "utf32be";

/**
 * The UTF-16 or UTF-32 byte order mark a file opens with. UTF-32 is checked first:
 * its LE mark `FF FE 00 00` starts with the UTF-16 LE mark, and reading it as UTF-16
 * interleaves NULs that hide a credential from both secret scans.
 */
export function wideBom(bytes: Uint8Array): WideBom | null {
  const [a, b, c, d] = bytes;
  if (a === 0xff && b === 0xfe && c === 0 && d === 0) return "utf32le";
  if (a === 0 && b === 0 && c === 0xfe && d === 0xff) return "utf32be";
  if (a === 0xff && b === 0xfe) return "utf16le";
  if (a === 0xfe && b === 0xff) return "utf16be";
  return null;
}

/**
 * The byte order mark a file opens with, UTF-8 included. The release scan and the
 * personal-kit proposal scan both classify BOMs through this one function.
 */
export function byteOrderMark(bytes: Uint8Array): "utf8" | WideBom | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf8";
  return wideBom(bytes);
}

/** Strictly decodes BOM-marked UTF-32 to a string without its BOM, or null when malformed. */
function decodeUtf32(bytes: Uint8Array, littleEndian: boolean): string | null {
  if (bytes.length % 4 !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: string[] = [];
  for (let at = 4; at < bytes.length; at += 4) {
    const cp = view.getUint32(at, littleEndian);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    parts.push(String.fromCodePoint(cp));
  }
  return parts.join("");
}

/**
 * Decodes a UTF-16 or UTF-32 file, or null when it is malformed or holds U+0000:
 * text that must be NUL-free as UTF-8 must not get NULs past the scan by being wide.
 */
export function decodeWide(bytes: Uint8Array, bom: WideBom): string | null {
  const text = decodeWideRaw(bytes, bom);
  return text === null || text.includes("\u0000") ? null : text;
}

function decodeWideRaw(bytes: Uint8Array, bom: WideBom): string | null {
  if (bom === "utf32le" || bom === "utf32be") return decodeUtf32(bytes, bom === "utf32le");
  return decodeUtf16(bytes, bom === "utf16le" ? "le" : "be");
}
