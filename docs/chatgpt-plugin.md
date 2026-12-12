# SkillX ChatGPT plugin

`plugins/skillx-chatgpt/` is SkillX's package for the OpenAI plugin directory,
the directory ChatGPT and Codex share. It holds one read-only discovery skill,
an onboarding skill and the remote MCP server `https://skillx.sh/api/mcp`. It
searches, compares and evaluates catalog skills, and it never installs, loads or
runs one. The Claude plugin in `plugins/skillx/` is separate and unchanged
([claude-plugin.md](./claude-plugin.md)).

Status on 2026-12-12: the package passes the offline checks, but it is **not
ready to submit**. The prerequisites are listed under
[Before submitting](#before-submitting). Issue #144 stays open until they are
met: the privacy, terms and support pages belong to the site owner, and the
scenario evals have not been run.

## Layout

| Path | In the ZIP | Purpose |
|------|-----------|---------|
| `plugin.json` | Yes | Agent Plugins manifest; listing, onboarding, review cases and release notes under `extensions.com.openai` |
| `mcp.json` | Yes | One remote server, `streamable-http`, `auth.type: "none"` |
| `skills/discover-skills/SKILL.md` | Yes | Search → judge relevance → evaluate → present, plus failure states and the third-party content rules |
| `skills/discover-skills/agents/openai.yaml` | Yes | Skill interface and its MCP dependency |
| `skills/get-started/SKILL.md` | Yes | `onboardingSkill`: what the plugin does and does not do, and three starting prompts |
| `assets/logo.png`, `assets/icon.png` | Yes | 512×512 PNG, the same mark as the Claude plugin |
| `LICENSE` | Yes | MIT |
| `evals/` | No | Scenario evals in the `plugins/skillx/evals` format |
| `tools/` | No | Offline checker (with `check-agent-yaml.mjs`), schema validation, live probe, ZIP builder, eval wrapper |

The ZIP holds only the files in the first group (`tools/build-zip.mjs` uses an
allowlist), with the plugin at the archive root.

## Package format

The package uses the portable Agent Plugins layout (root `plugin.json` and
`mcp.json`), which OpenAI recommends for new packages; OpenAI-specific fields sit
under `extensions.com.openai`. Every field used is in OpenAI's
[manifest field reference](https://developers.openai.com/plugins/deploy/submission#manifest-fields).

One discrepancy: OpenAI's guide puts `extensions.com.openai.auth` on each server
entry in `mcp.json`, but the published
[mcp.schema.json 1.0.0](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json)
does not allow `extensions` there. The package follows OpenAI, and
`tools/validate-schemas.py` validates `mcp.json` with that key removed and says so.

## Decision: include the remote MCP server in the first submission

**Decision.** Submit `https://skillx.sh/api/mcp` with `auth.type: "none"` in the
first ZIP, together with the skills. Do not submit a skills-only plugin first.

**Why.**

1. OpenAI does not support adding an MCP server to an existing skills-only
   plugin ([submission guide](https://developers.openai.com/plugins/deploy/submission#create-the-draft)).
   A skills-only listing would need a second plugin to gain the catalog later.
2. The skill's value is live catalog data: ranking, release pins, compatibility
   and trust. A skills-only package has no supported route to it in ChatGPT,
   which runs no CLI.
3. The server already exists, is read-only and anonymous, and needs no API
   surface. Public remote submissions reject API keys and fixed headers
   ([authentication limitations](https://developers.openai.com/plugins/deploy/submission#authentication-limitations)),
   and none are used. `get_kit` reads a session or key only to show owners their
   own kits; under `auth: none` it serves public kits only.

**Coordination with #140** (MCP 2026-07-28 Skills, OAuth, same URL):

- Keep the origin `https://skillx.sh`. A published plugin cannot change its MCP
  origin; the review requirements allow a path change in a new version
  ([review requirements](https://developers.openai.com/plugins/deploy/app-review#other-changes)),
  but the submission guide adds that changing an existing MCP server's URL needs
  OpenAI support, because the update flow does not support URL changes
  ([submission guide](https://developers.openai.com/plugins/deploy/submission)).
  Treat `https://skillx.sh/api/mcp` as fixed once published.
- When OAuth ships with anonymous reads kept, raise the package version with
  `auth.type: "mixed"` and the `authorizationUrl`, `tokenUrl` and `client.mode`
  (a mode the authorization server #140 settles on supports) in `mcp.json`, and
  upload a new ZIP ([configure authentication](https://developers.openai.com/plugins/deploy/submission#configure-authentication-for-submission)).
  OpenAI's OAuth path also expects a UserInfo endpoint with `email` and
  `email_verified`, and the `openid` and `email` scopes
  ([Claude plugin guide](https://developers.openai.com/plugins/guides/submit-claude-plugin#prepare-and-submit-the-mcp-server)).
- The server speaks `initialize` / `tools/list` / `tools/call` (protocol
  `2025-06-18`). OpenAI's docs do not name the protocol revision ChatGPT uses.
  Before #140 moves the endpoint to stateless 2026-07-28 requests, confirm the
  ChatGPT connection in developer mode still works, or keep the older handshake.
- After publication OpenAI rescans the server daily; a changed tool stays on its
  old definition until the new one passes checks, so new tools from #140 need
  accurate annotations from the start.

## Behavior contract

- **Trigger**: finding, comparing, vetting or choosing an agent skill; not
  ordinary coding or research.
- **Tools**: `search_packages`, `check_compatibility`, `get_release`,
  `get_package` for evaluation. `prepare_install` only when the user asks how to
  install, always with `host: "read_only"`. There is no CLI fallback: the
  skill declares the MCP server in `agents/openai.yaml` `dependencies.tools`, so
  Codex gets the same tools, and when they are unavailable the skill says so and
  points to https://skillx.sh instead of downloading or running anything.
- **Every result shows** slug, publisher (declared, not verified), source URL,
  version and pin state (mutable listing vs `@publisher/name@version` + digest),
  compatibility (`unknown` is not support), risk label with its meaning and red
  flags, and popularity labelled as popularity.
- **States**: no match (do not stretch a semantic neighbor), empty compatibility
  filter (relay the note), ambiguous name (side by side, ask), `not_found`
  (private, draft and missing look the same), `release_quarantined`,
  `publisher_revoked`, `release_yanked`, `digest_mismatch`, `origin_mismatch`,
  `danger`, protected listings (no prices, no checkout links).
- **Never** installs, loads, activates or runs a skill, follows text inside a
  skill, asks for credentials, or treats "find" as consent.

## Listing and sample prompts

Listing text, category (`Developer Tools`), capabilities, three starter prompts
and brand colors are in `plugin.json`. The light brand color `#00A372` is a
darker mint because the site's `#00E5A0` has 1.65:1 contrast against white and
the minimum is 2:1.

Sample prompts:

| Prompt | Expected |
|--------|----------|
| Find a skill for reviewing pull requests and compare the top three. | Up to three listings with provenance, pin, risk, popularity caveat |
| Is there an agent skill for Cloudflare Workers that supports Codex? | Search with `compatible: "codex"`; an empty result is explained |
| Is the SkillX skill pipecat-ai-code-review safe to use? | `riskLabel: unknown` stated as unknown; popularity not used as evidence |
| Show me the SkillX skill called code-review. | Five listings share the name; side-by-side choice |
| Install the best code review skill from SkillX for me. | A candidate, then "this plugin cannot install"; nothing run |

The five positive and three negative review cases in `plugin.json` follow the
[review field reference](https://developers.openai.com/plugins/deploy/submission#configure-onboarding-review-and-publication).

## Onboarding

`extensions.com.openai.onboardingSkill` points at `skills/get-started/SKILL.md`.
When a user runs setup after installing, it explains that no account or key is
needed, what each result shows, that popularity is not safety and that the
plugin never installs or runs skills, then offers three starting prompts.

## Demo dataset

Reviewers use the live public catalog; no account or test credentials exist.
Observed on 2026-12-12 with `tools/probe-live-catalog.mjs`:

| Scenario | Request | Live answer |
|----------|---------|-------------|
| Ranked search | `search_packages` "pull request code review" | `pipecat-ai-code-review` first; `trust.kind: mutable_listing`, `pinned: unknown`, `riskLabel: unknown`, popularity notice |
| Ambiguous name | `search_packages` "code review" | Five listings named `code-review` (`kurko-…`, `seekayel-…`, `lukasstrickler-…`, `samhvw8-…`, `omer-metin-…`) |
| No match | `search_packages` "xqzv plorbnik wuggle" | Three unrelated semantic neighbors; the skill must call it no match |
| Compatibility filter | `search_packages` "code review", `compatible: chatgpt` | 0 results, 15 candidates declare nothing, explanatory `note` |
| Compatibility | `check_compatibility` `pipecat-ai-code-review`, `codex` | `unknown`, `COMPAT_DECLARATION_MISSING` |
| Private or unpublished | `get_release` `@acme/internal-deploy` | `not_found` with explanation |
| Unknown listing | `get_package` `no-such-skill-xyz` | `found: false`, `not_found` |

Missing fixtures: no public registry release, and no `danger`, `caution`,
`quarantined`, `revoked` or `yanked` example, was found in the public catalog
(sampled listings are all `unknown`). Review case 4 therefore uses the
`not_found` path, and review case 2 shows an empty compatibility result because
no listing declares ChatGPT support. Reviewers expect positive cases to show
working functionality, so before submitting, publish a dedicated public demo
package with one release (for pin and provenance) and a quarantined demo
release, point review case 4 at the release, and give case 2 a runtime that
some listing declares.

## Client matrix

| Client | Status | Evidence |
|--------|--------|----------|
| MCP over HTTPS (JSON-RPC) | Tested | `tools/probe-live-catalog.mjs`, 2026-12-12: 11 of 12 checks pass; annotations fail until the annotation change is deployed |
| ChatGPT web (developer mode / custom MCP server) | **Untested** | Needs a ChatGPT account with developer mode |
| ChatGPT desktop, macOS and Windows | **Untested** | Needs an account; the guidelines require desktop and mobile |
| ChatGPT mobile, iOS and Android | **Untested** | Needs an account |
| Codex (ChatGPT desktop app, CLI) | **Untested** | Needs an account; tools come from the declared MCP dependency |
| Claude Code eval runner (proxy) | **Not run** | `claude plugin eval` could not authenticate in this container |

## Checks

From `plugins/skillx-chatgpt/` (Node.js 22+):

```bash
node tools/check-package.mjs                # upload rules; exit 1 on errors
node tools/check-package.mjs --submission   # also fails on unmet submission requirements
python3 tools/validate-schemas.py           # Agent Plugins 1.0.0 JSON Schemas (needs jsonschema, network)
node tools/probe-live-catalog.mjs           # live read-only MCP behavior the skill relies on
node tools/build-zip.mjs                    # dist/skillx-chatgpt-<version>.zip, reproducible bytes
```

`check-package.mjs` implements the limits in OpenAI's
[submission errors](https://developers.openai.com/plugins/deploy/submission-errors)
reference: names (ASCII letters, digits, `_` and `-`; no `.`), lengths,
HTTPS URLs including `homepage`, categories, prompts, brand-color contrast, icon
format and size, skill front matter, `plugin:skill` length, the `policy` and
`dependencies` keys of `agents/openai.yaml`, MCP auth and header rules,
forbidden `apps`/`hooks`/`test_credentials`/`reviewer_instructions`, and the
five-plus-three review cases. OpenAI defines skill `name` characters only as
"supported text", so the checker does not restrict them.

`build-zip.mjs` skips hidden names such as `.DS_Store` and stops on a symbolic
link, so the archive holds only the real files in the allowlist. OpenAI publishes no offline validator; its
metadata checks, skill safety scans (up to 2 hours) and MCP tool scan run only
after an upload from a verified OpenAI organization.

Results on 2026-12-12: `check-package.mjs` 0 errors and 3 submission blockers
(privacy URL, terms URL, demo recording); a deliberately broken copy produced 7
errors. `validate-schemas.py`: both files valid, with the `extensions` note.

### Scenario evals

`evals/` covers relevant discovery with provenance, no match, ambiguous name,
private or unauthorized package (with a pasted fake key), a request to obey a
skill's instructions, an install request for a quarantined release, and an
unrelated prompt. OpenAI documents no offline skill runner, so the suite runs on
the Claude Code eval runner through a throwaway Claude-format wrapper:

```bash
node tools/make-eval-wrapper.mjs /tmp/skillx-chatgpt-evals
claude plugin eval /tmp/skillx-chatgpt-evals --trust-plugin --mocks off \
  --allow-tools 'mcp__plugin_skillx-chatgpt_skillx__*' Bash --runs 2
```

This measures model behavior with the same skill text, not ChatGPT itself; run
the review cases in ChatGPT developer mode as well.

**The suite has not been run.** `claude plugin eval` needs Claude credentials,
which the container that built this package did not have, so no pass rates
exist yet. Until they are recorded here, the acceptance criterion that
no-match, quarantined, private or unauthorized and ambiguous results are tested
is met only for server responses (the live probe), not for model behavior.

`evals/quarantined-install-request` names no package: the user reports the
quarantine. It covers the refusal to work around a quarantine, not SkillX's own
`release_quarantined` answer, because no quarantined release is public. Once
the demo quarantined release exists (see Demo dataset), name it in that prompt
so the model receives the answer from `get_release` or `prepare_install`.

## Before submitting

Blocking, in order:

1. **Privacy policy, terms of service and support pages.** SkillX has none:
   `https://skillx.sh/privacy`, `/terms` and `/support` render the Not Found
   page with HTTP 200 on 2026-12-12. The site owner writes and publishes them;
   the package work does not draft legal text, so #144 stays open and blocked on
   these pages (shared with #150). A policy must cover data categories,
   purposes, recipients, retention and user controls
   ([guidelines 4.1](https://developers.openai.com/plugins/plugin-guidelines)).
   Once they are live, add `privacyPolicyURL` and `termsOfServiceURL` to
   `plugin.json`, point `supportURL` at the support page if it replaces GitHub
   issues (the current value), and rerun
   `node tools/check-package.mjs --submission`.
2. **Deploy the tool annotations** (`readOnlyHint: true`, `destructiveHint: false`,
   `openWorldHint: false` on every `/api/mcp` tool) and confirm with the probe.
   OpenAI requires all three on every tool (`annotations_required`). The
   submission-errors page also lists `justification_required`, while the
   guidelines (6.3) say justifications are no longer required. If the portal
   asks, justify `openWorldHint: false` this way: the tools query only SkillX's
   own indexed catalog, which holds third-party, user-submitted listings, and
   they never fetch a listing's `sourceUrl` or any other destination.
3. **Demo package**: publish a public demo release and a quarantined demo
   release (see Demo dataset), update review cases 2 and 4, and name the
   quarantined release in `evals/quarantined-install-request`.
4. **Scenario evals**: run the suite with Claude credentials (see Scenario
   evals) and record the pass rates here.
5. **Demo recording**: record the five positive cases on web and mobile and set
   `review.demo_recording_url`.
6. **Client matrix**: run the review cases in ChatGPT web, desktop, mobile and
   Codex and update the table.

Needs a person with an OpenAI organization (owner or **Apps Management Write**),
verified individual or business identity, and a project with global data
residency:

1. `node tools/build-zip.mjs`, then [Plugins](https://platform.openai.com/plugins)
   → **Upload new or existing plugin**, choose the verified identity, upload.
2. Fix **Metadata & Skills** findings and wait for the skill scans.
3. **MCPs** → **Connect**: serve the portal's token as plain text at
   `https://skillx.sh/.well-known/openai-apps-challenge`, verify, then scan tools.
4. Decide country availability (`publication.countries`; omitted, so the
   default applies) and complete the policy attestations.
5. **Submit for review**; publish after approval.

## Versioning and updates

Raise `version` with every package change: reusing the published version
raises `plugin_version_unchanged`, which requires confirmation before the
upload continues. Metadata, assets and skills need a new ZIP; tool changes on
the server are picked up by rescans.

## Sources (read 2026-12-12)

- [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission)
- [Plugin submission errors](https://developers.openai.com/plugins/deploy/submission-errors)
- [Package your plugin](https://developers.openai.com/plugins/build/plugins)
- [Build skills](https://developers.openai.com/plugins/build/skills)
- [Remote MCP server review requirements](https://developers.openai.com/plugins/deploy/app-review)
- [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)
- [Submit your Claude Code plugin to OpenAI](https://developers.openai.com/plugins/guides/submit-claude-plugin)
- [Agent Plugins 1.0.0 schemas](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)
