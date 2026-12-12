#!/usr/bin/env node
/**
 * OpenAI documents no offline runner for plugin skills, so the scenario evals in
 * evals/ run on the Claude Code plugin eval runner as a proxy for model behavior.
 * This script copies the provider-neutral skills, the evals and the same remote MCP
 * server into a throwaway Claude-format plugin named `skillx-chatgpt` (tools become
 * mcp__plugin_skillx-chatgpt_skillx__*). Nothing here is part of the upload ZIP.
 *
 * Usage: node tools/make-eval-wrapper.mjs <empty-dir>
 *        claude plugin eval <empty-dir> --trust-plugin --mocks off --allow-tools 'mcp__plugin_skillx-chatgpt_skillx__*' Bash
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2];
if (!target) {
  console.error("Usage: node tools/make-eval-wrapper.mjs <empty-dir>");
  process.exit(2);
}
const out = resolve(target);
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error(`${out} is not empty; pass a new or empty directory.`);
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
const server = Object.entries(JSON.parse(readFileSync(join(ROOT, "mcp.json"), "utf8")).mcpServers)[0];

mkdirSync(join(out, ".claude-plugin"), { recursive: true });
writeFileSync(join(out, ".claude-plugin", "plugin.json"), JSON.stringify({
  name: "skillx-chatgpt",
  version: manifest.version,
  description: manifest.description,
}, null, 2));
writeFileSync(join(out, ".mcp.json"), JSON.stringify({
  mcpServers: { [server[0]]: { type: "http", url: server[1].url } },
}, null, 2));
cpSync(join(ROOT, "skills"), join(out, "skills"), { recursive: true });
cpSync(join(ROOT, "evals"), join(out, "evals"), { recursive: true, filter: (src) => !src.includes(`${join("evals", "results")}`) });
console.log(out);
