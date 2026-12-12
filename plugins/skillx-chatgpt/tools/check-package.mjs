#!/usr/bin/env node
/**
 * Offline check of this plugin package against the rules OpenAI documents for
 * plugin directory uploads and final submission:
 *   https://developers.openai.com/plugins/deploy/submission
 *   https://developers.openai.com/plugins/deploy/submission-errors
 * It is not OpenAI's validator. The portal's metadata checks, skill safety scans
 * and MCP tool scan still run after upload and need an OpenAI organization.
 *
 * Usage: node tools/check-package.mjs [--submission]
 *   errors   break an upload (exit 1)
 *   blockers are unmet final-submission requirements (exit 1 only with --submission)
 */
import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentYamlProblems } from "./check-agent-yaml.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [], blockers = [], notes = [];
const err = (m) => errors.push(m), block = (m) => blockers.push(m);

const CATEGORIES = ["Productivity", "Creativity", "Developer Tools", "Business & Operations", "Data & Analytics",
  "Communication", "Education & Research", "Security", "Finance", "Healthcare", "Travel", "Entertainment", "Other"];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const oneLine = (s) => typeof s === "string" && s.trim() !== "" && !/[\r\n]/.test(s);

function json(rel) {
  try { return JSON.parse(readFileSync(join(ROOT, rel), "utf8")); } catch (e) { err(`${rel}: ${e.message}`); return null; }
}
function text(field, value, max, { single = true, required = true } = {}) {
  if (value === undefined) { if (required) err(`${field} is required`); return; }
  if (typeof value !== "string" || value.trim() === "") return err(`${field} must be a non-empty string`);
  if (single && !oneLine(value)) err(`${field} must be one line`);
  if ([...value].length > max) err(`${field} is ${[...value].length} characters; the limit is ${max}`);
}
function url(field, value, { requiredForMcp = false, max = 1024 } = {}) {
  if (value === undefined) { if (requiredForMcp) block(`${field} is required for a remote MCP submission`); return; }
  let u; try { u = new URL(value); } catch { return err(`${field} is not a URL`); }
  if (u.protocol !== "https:") err(`${field} must use HTTPS`);
  if (u.username || u.password) err(`${field} must not embed credentials`);
  if (value.length > max) err(`${field} exceeds ${max} characters`);
}
function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }
function color(field, value, against) {
  if (value === undefined) return;
  if (!/^#[0-9A-Fa-f]{6}$/.test(value)) return err(`${field} must be #RRGGBB`);
  if (contrast(value, against) < 2) err(`${field} needs at least 2:1 contrast against ${against}`);
}
function icon(field, rel, required) {
  if (rel === undefined) { if (required) err(`${field} is required`); return; }
  if (!rel.startsWith("./") || rel.includes("..")) return err(`${field} must be a ./ path inside the plugin`);
  const file = join(ROOT, rel);
  if (!existsSync(file) || !statSync(file).isFile()) return err(`${field}: ${rel} does not exist`);
  if (!/\.(png|jpe?g|webp|svg)$/i.test(rel)) return err(`${field}: unsupported image format`);
  if (statSync(file).size > 5 * 1024 * 1024) err(`${field}: image exceeds 5 MiB`);
  if (/\.png$/i.test(rel)) {
    const buf = readFileSync(file);
    if (buf.toString("latin1", 1, 4) !== "PNG") return err(`${field}: extension does not match content`);
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (w !== h) err(`${field}: image must be square (${w}x${h})`);
    if (w < 48 || w > 4096) err(`${field}: image must be 48 to 4096 px (${w})`);
  }
}
function frontmatter(src) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(src);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return { fields, body: m[2] };
}

const manifest = json("plugin.json") ?? {};
if (manifest.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") err("plugin.json $schema must be the Agent Plugins 1.0.0 schema");
// Agent Plugins allows "." in names; OpenAI's plugin_name_format allows only ASCII letters, digits, "_" and "-".
if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(manifest.name ?? "") || manifest.name.length > 64) err("name must start with an ASCII letter or digit, use only ASCII letters, digits, _ and -, and be at most 64 characters");
if (!SEMVER.test(manifest.version ?? "")) err("version must be a semantic version");
text("description", manifest.description, 1024, { single: false });
text("author.name", manifest.author?.name, 120);
url("author.url", manifest.author?.url);
url("homepage", manifest.homepage, { max: 2048 });
if ((manifest.keywords ?? []).length > 25) err("keywords: at most 25");

const oai = manifest.extensions?.["com.openai"] ?? {};
const ui = oai.interface ?? {};
for (const banned of ["apps", "hooks"]) if (oai[banned] !== undefined) err(`extensions.com.openai.${banned} cannot be submitted`);
for (const banned of ["test_credentials", "reviewer_instructions"]) if (oai.review?.[banned] !== undefined) err(`review.${banned} is rejected in the ZIP`);
text("interface.displayName", ui.displayName, 30);
text("interface.shortDescription", ui.shortDescription, 30);
text("interface.longDescription", ui.longDescription, 4000, { single: false });
text("interface.developerName", ui.developerName, 80);
if (!CATEGORIES.includes(ui.category)) err(`interface.category must be one of: ${CATEGORIES.join(", ")}`);
const caps = ui.capabilities ?? [];
if (caps.length > 20 || caps.some((c) => !oneLine(c) || c.length > 120)) err("interface.capabilities: at most 20 one-line labels of at most 120 characters");
const prompts = [].concat(ui.defaultPrompt ?? []);
if (prompts.length > 3) err("interface.defaultPrompt: at most 3");
if (new Set(prompts.map((p) => p.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase())).size !== prompts.length) err("interface.defaultPrompt must be unique");
for (const p of prompts) { if (!oneLine(p) || p.length > 128) err(`defaultPrompt too long or multi-line: ${p}`); if (/@\w/.test(p)) err(`defaultPrompt must not @mention: ${p}`); }
color("interface.brandColor", ui.brandColor, "#FFFFFF");
color("interface.brandColorDark", ui.brandColorDark, "#212121");
icon("interface.logo", ui.logo, true);
icon("interface.composerIcon", ui.composerIcon, true);

// Skills: skills/<name>/SKILL.md, immediate children only.
const skillNames = new Set();
const skillsDir = join(ROOT, "skills");
for (const dir of existsSync(skillsDir) ? readdirSync(skillsDir, { withFileTypes: true }) : []) {
  if (!dir.isDirectory()) { err(`skills/${dir.name}: files directly under skills/ are ignored`); continue; }
  if (dir.name.startsWith(".")) err(`skills/${dir.name}: hidden skill directory`);
  const file = join(skillsDir, dir.name, "SKILL.md");
  if (!existsSync(file)) { err(`skills/${dir.name}: missing SKILL.md`); continue; }
  const fm = frontmatter(readFileSync(file, "utf8"));
  if (!fm) { err(`skills/${dir.name}/SKILL.md: missing YAML front matter`); continue; }
  const { name, description } = fm.fields;
  if (!name) err(`skills/${dir.name}: name is required`);
  if (!description || description.length > 1024) err(`skills/${dir.name}: description is required, at most 1024 characters`);
  if (!fm.body.trim()) err(`skills/${dir.name}: instructions must not be empty`);
  if (`${manifest.name}:${name}`.length > 64) err(`skills/${dir.name}: plugin:skill identity exceeds 64 characters`);
  if (skillNames.has(name)) err(`skills/${dir.name}: duplicate skill name ${name}`);
  skillNames.add(name);
  const agent = join(skillsDir, dir.name, "agents", "openai.yaml");
  if (existsSync(agent)) {
    const y = readFileSync(agent, "utf8");
    for (const key of ["display_name", "short_description"]) if (!new RegExp(`^\\s+${key}:\\s*\\S`, "m").test(y)) err(`${dir.name}/agents/openai.yaml: interface.${key} is required`);
    for (const m of agentYamlProblems(y)) err(`${dir.name}/agents/openai.yaml: ${m}`);
  }
}
if (skillNames.size === 0) err("the package needs at least one skill");
if (oai.onboardingSkill !== undefined && !existsSync(join(ROOT, oai.onboardingSkill))) err("onboardingSkill must point at an included SKILL.md");

// MCP: exactly one connectable remote server with explicit auth.
const hasMcp = existsSync(join(ROOT, "mcp.json"));
if (hasMcp) {
  const mcp = json("mcp.json") ?? {};
  if (mcp.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json") err("mcp.json $schema must be the Agent Plugins 1.0.0 MCP schema");
  const servers = Object.entries(mcp.mcpServers ?? {});
  if (servers.length !== 1) err("declare exactly one MCP server (only one can be connected per plugin)");
  for (const [name, s] of servers) {
    if (s.type !== "streamable-http") err(`${name}: type must be streamable-http`);
    url(`${name}.url`, s.url);
    if (s.headers && Object.keys(s.headers).length) err(`${name}: public submissions reject non-empty headers`);
    const auth = s.extensions?.["com.openai"]?.auth;
    if (!["none", "oauth", "mixed"].includes(auth?.type)) err(`${name}: extensions.com.openai.auth.type must be none, oauth or mixed`);
    if (auth && auth.type !== "none" && !(auth.authorizationUrl && auth.tokenUrl && auth.client?.mode)) err(`${name}: OAuth needs authorizationUrl, tokenUrl and client.mode`);
  }
  url("interface.websiteURL", ui.websiteURL, { requiredForMcp: true });
  url("interface.supportURL", ui.supportURL, { requiredForMcp: true });
  url("interface.privacyPolicyURL", ui.privacyPolicyURL, { requiredForMcp: true });
  url("interface.termsOfServiceURL", ui.termsOfServiceURL, { requiredForMcp: true });
  const cases = oai.review?.test_cases ?? {};
  const pos = cases.positive ?? [], neg = cases.negative ?? [];
  if (pos.length !== 5) block(`exactly 5 positive test cases are required (have ${pos.length})`);
  if (neg.length !== 3) block(`exactly 3 negative test cases are required (have ${neg.length})`);
  pos.forEach((c, i) => { for (const k of ["description", "prompt", "tools_triggered", "expected_behavior"]) if (!c[k]) err(`positive case ${i + 1}: ${k} is required`); });
  neg.forEach((c, i) => { for (const k of ["description", "prompt"]) if (!c[k]) err(`negative case ${i + 1}: ${k} is required`); });
  if (!oai.review?.demo_recording_url) block("review.demo_recording_url is required for MCP review");
  if (!oai.publication?.release_notes) block("publication.release_notes is required");
  notes.push("Not checkable offline: MCP domain verification, the MCP tool scan (explicit readOnlyHint/openWorldHint/destructiveHint on every tool), skill safety scans, verified developer identity and policy attestations.");
}

const report = (label, list) => list.length && console.log(`${label}:\n${list.map((m) => `  - ${m}`).join("\n")}`);
report("Errors (block upload)", errors);
report("Submission blockers", blockers);
report("Notes", notes);
console.log(`\n${errors.length} error(s), ${blockers.length} submission blocker(s).`);
process.exit(errors.length || (process.argv.includes("--submission") && blockers.length) ? 1 : 0);
