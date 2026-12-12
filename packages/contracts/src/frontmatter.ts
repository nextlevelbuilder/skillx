/**
 * The YAML frontmatter block of a Markdown file such as SKILL.md: the lines
 * between a leading `---` line and the next `---` line. A leading BOM and
 * CRLF line endings are tolerated. Returns null when there is no closed block.
 */
export function frontmatterBlock(text: string): string | null {
  const lines = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") return null;
  for (let i = 1; i < lines.length; i++) if (lines[i]!.trimEnd() === "---") return lines.slice(1, i).join("\n");
  return null;
}
