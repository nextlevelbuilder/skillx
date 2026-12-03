/**
 * Deterministic static assessment of a full immutable release tree for the
 * `skillx.security-attestation/v1` engine `skillx-static`. Reads bytes only;
 * never executes, fetches or follows anything. Reuses the publish scan
 * (`scanRelease`) and adds threat-model rules for scripts and configuration.
 * Findings carry a rule and a path, never content. Content it cannot read as
 * text (binaries, oversized files) and mutable external dependencies make
 * coverage `partial`, which the attestation records as UNKNOWN risk.
 */
import type { AttestationEngine, AttestationFinding, RiskLevel, ThreatCategory } from "@skillx/contracts";
import { SECURITY_ATTESTATION_MAX_FINDINGS, SECURITY_ATTESTATION_MAX_PATH_BYTES, SEVERITY_ORDER, severityRank } from "@skillx/contracts";
import { MAX_SCANNED_TEXT_BYTES, scanRelease } from "~/lib/releases/release-scan";
import { scanContent } from "~/lib/security/content-scanner";

export const STATIC_ENGINE: Omit<AttestationEngine, "outcome"> = { kind: "static", id: "skillx-static", version: "1" };

export interface StaticAssessment {
  engine: AttestationEngine;
  findings: AttestationFinding[];
  coverage: "complete" | "partial";
  /** Sorted, unique. */
  reasonCodes: string[];
  /** Most severe finding, or null when there is none. */
  worst: Exclude<RiskLevel, "UNKNOWN"> | null;
}

type Severity = AttestationFinding["severity"];
type Rule = { category: ThreatCategory; severity: Severity; ruleId: string; regex: RegExp; scriptsOnly?: boolean };

/** Kinds produced by `scanRelease` (`danger:<kind>:<path>`). */
const DANGER_KINDS: Record<string, [ThreatCategory, Severity]> = {
  "prompt-injection": ["prompt_injection", "HIGH"],
  "invisible-chars": ["hidden_instructions", "HIGH"],
  "ansi-escape": ["hidden_instructions", "HIGH"],
  "js-protocol": ["hidden_instructions", "HIGH"],
  "data-html": ["hidden_instructions", "HIGH"],
  "shell-injection": ["unsafe_script", "HIGH"],
  "non-utf8-text": ["hidden_instructions", "HIGH"],
  "text-too-large": ["hidden_instructions", "HIGH"],
};

/** Caution signals from the SKILL.md scanner, kept below HIGH. */
const CAUTION_KINDS: Record<string, [ThreatCategory, Severity]> = {
  "base64-block": ["hidden_instructions", "MEDIUM"],
  "hidden-html-comment": ["hidden_instructions", "MEDIUM"],
  "url-shortener": ["remote_dependency", "LOW"],
  "env-access": ["credential_access", "LOW"],
  "child-process": ["unsafe_script", "LOW"],
};

const RULES: readonly Rule[] = [
  { category: "remote_dependency", severity: "HIGH", ruleId: "static.pipe_to_shell", regex: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i },
  { category: "destructive_write", severity: "HIGH", ruleId: "static.recursive_delete_root", regex: /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(?:--no-preserve-root\s+)?(?:\/|~|\$HOME)(?:\s|$|\/\*)/i },
  { category: "credential_access", severity: "HIGH", ruleId: "static.credential_store_read", regex: /(?:~|\$HOME|%USERPROFILE%)[\\/](?:\.ssh[\\/]id_|\.aws[\\/]credentials|\.netrc|\.docker[\\/]config\.json|\.kube[\\/]config|\.config[\\/]gh[\\/]hosts)/i },
  { category: "persistence", severity: "MEDIUM", ruleId: "static.persistence_hook", regex: /\bcrontab\s+-|>>\s*(?:~|\$HOME)\/\.(?:bash|zsh)rc\b|\blaunchctl\s+load\b|\bsystemctl\s+(?:--user\s+)?enable\b|\bschtasks\s+\/create\b/i },
  { category: "privilege_escalation", severity: "MEDIUM", ruleId: "static.sudo", regex: /(?:^|[;&|]\s*|\s)sudo\s+\S/m, scriptsOnly: true },
  { category: "data_exfiltration", severity: "MEDIUM", ruleId: "static.upload_command", regex: /\bcurl\b[^\n]*\s(?:-d|--data(?:-binary)?|-F|--form|-T|--upload-file)\s/i, scriptsOnly: true },
  { category: "network_behavior", severity: "LOW", ruleId: "static.network_call", regex: /\b(?:curl|wget|fetch\(|requests\.(?:get|post)|urllib|Invoke-WebRequest)\b/i, scriptsOnly: true },
];

const SCRIPT = /(?:^|\/)scripts\/|\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|lua)$/i;
const DEPENDENCY_FILES = /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pyproject\.toml|Gemfile|go\.mod|Cargo\.toml)$/;
/** A dependency pinned to a mutable source (branch/URL), not a registry version. */
const MUTABLE_DEPENDENCY = /(?:git\+|github:|https?:\/\/|git@)[^\s"']+/;

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.length > MAX_SCANNED_TEXT_BYTES || bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const findingKey = (f: AttestationFinding) => `${f.category}|${f.ruleId}|${f.path ?? ""}`;

/** Assesses every file of a release tree. Pure and synchronous. */
export function assessStatic(files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): StaticAssessment {
  const found = new Map<string, AttestationFinding>();
  const reasons = new Set<string>();
  const add = (category: ThreatCategory, severity: Severity, ruleId: string, path?: string) => {
    const keepPath = path && new TextEncoder().encode(path).length <= SECURITY_ATTESTATION_MAX_PATH_BYTES;
    const f: AttestationFinding = { category, severity, engine: "static", ruleId, ...(keepPath ? { path } : {}) };
    const prev = found.get(findingKey(f));
    if (!prev || severityRank(prev.severity) < severityRank(severity)) found.set(findingKey(f), f);
  };
  for (const entry of scanRelease(files).findings) {
    const [, kind, ...rest] = entry.split(":");
    const path = rest.join(":");
    if (kind?.startsWith("secret-")) add("credential_access", "CRITICAL", `static.secret_${kind.slice(7).replaceAll("-", "_")}`, path);
    else if (kind && DANGER_KINDS[kind]) add(...DANGER_KINDS[kind], `static.${kind.replaceAll("-", "_")}`, path);
    if (kind === "non-utf8-text" || kind === "text-too-large") reasons.add("coverage.unreadable_text");
  }
  for (const { path, bytes } of files) {
    const text = decodeText(bytes);
    if (text === null) {
      reasons.add("coverage.unscanned_binary_or_large");
      continue;
    }
    const isScript = SCRIPT.test(path) || text.startsWith("#!");
    if (isScript) add("unsafe_script", "LOW", "static.script_present", path);
    for (const rule of RULES) if ((!rule.scriptsOnly || isScript) && rule.regex.test(text)) add(rule.category, rule.severity, rule.ruleId, path);
    if (/\.(?:md|markdown|mdx|txt)$/i.test(path)) {
      for (const finding of scanContent(text).findings) {
        const kind = finding.startsWith("caution:") ? finding.slice(8) : null;
        if (kind && CAUTION_KINDS[kind]) add(...CAUTION_KINDS[kind], `static.${kind.replaceAll("-", "_")}`, path);
      }
    }
    if (DEPENDENCY_FILES.test(path) && MUTABLE_DEPENDENCY.test(text)) {
      add("remote_dependency", "MEDIUM", "static.mutable_dependency", path);
      reasons.add("coverage.mutable_external_dependency");
    }
  }
  const all = [...found.values()].sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || findingKey(a).localeCompare(findingKey(b)));
  if (all.length > SECURITY_ATTESTATION_MAX_FINDINGS) reasons.add("static.findings_truncated");
  const findings = all.slice(0, SECURITY_ATTESTATION_MAX_FINDINGS);
  const worstRank = findings.reduce((m, f) => Math.max(m, severityRank(f.severity)), -1);
  const coverage = [...reasons].some((r) => r.startsWith("coverage.")) ? "partial" : "complete";
  return {
    engine: { ...STATIC_ENGINE, outcome: "completed" },
    findings,
    coverage,
    reasonCodes: [...reasons].sort(),
    worst: worstRank < 0 ? null : (SEVERITY_ORDER[worstRank] as Exclude<RiskLevel, "UNKNOWN">),
  };
}
