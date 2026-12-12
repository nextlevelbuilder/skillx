/**
 * Checks the agents/openai.yaml keys that OpenAI's plugin submission errors
 * constrain (https://developers.openai.com/plugins/deploy/submission-errors).
 * Used by check-package.mjs; dependency-free on purpose.
 */
// Child entries of a top-level YAML key, as [key, value] pairs at the first indent
// level. Enough for the flat agents/openai.yaml layout; not a YAML parser.
// Returns null when the key is absent and "inline" when it has an inline value.
function yamlBlock(src, key) {
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start < 0) return null;
  if (lines[start].slice(key.length + 1).replace(/#.*$/, "").trim() !== "") return "inline";
  const out = [];
  let indent = null;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) break;
    indent ??= lead;
    if (lead !== indent) continue;
    const kv = /^\s*([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    out.push(kv ? [kv[1], kv[2].replace(/\s+#.*$/, "").trim()] : [line.trim(), null]);
  }
  return out;
}
// Rules from OpenAI's submission errors: skill_agent_policy_wrong_type,
// skill_agent_allow_implicit_invocation_wrong_type, skill_agent_dependencies_wrong_type
// and skill_agent_dependency_unsupported.
export function agentYamlProblems(y) {
  const problems = [];
  const err = (m) => problems.push(m);
  const policy = yamlBlock(y, "policy");
  if (policy === "inline") err(`policy must be a YAML mapping`);
  else for (const [k, v] of policy ?? []) {
    if (!["products", "allow_implicit_invocation"].includes(k)) err(`policy may contain only products and allow_implicit_invocation (found ${k})`);
    if (k === "allow_implicit_invocation" && !/^(true|false)$/.test(v ?? "")) err(`policy.allow_implicit_invocation must be true or false`);
    if (k === "products" && v && !/^\[\s*"?(CHAT|CODEX)"?\s*(,\s*"?(CHAT|CODEX)"?\s*)?\]$/.test(v)) err(`policy.products must contain CHAT, CODEX or both`);
  }
  const deps = yamlBlock(y, "dependencies");
  if (deps === "inline") err(`dependencies must be a YAML mapping`);
  else for (const [k] of deps ?? []) if (k !== "tools") err(`only dependencies.tools is supported (found ${k})`);
  return problems;
}
