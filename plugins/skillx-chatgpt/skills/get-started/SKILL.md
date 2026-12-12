---
name: get-started
description: Introduce the SkillX plugin after installation, explain what it can and cannot do, and offer a first skill search. Use when the user runs setup for SkillX or asks how to use the SkillX plugin.
---

# Get started with SkillX

There is nothing to configure: SkillX needs no account, API key or settings.
Never ask the user for credentials.

Tell the user, briefly:

1. SkillX searches the public SkillX.sh catalog of AI agent skills and compares
   candidates.
2. Each result shows its publisher and source repository, whether it is a
   mutable listing or a pinned release, its declared compatibility with the
   runtime they name, and its SkillX risk label. Unknown facts stay "unknown".
3. Ratings and installs measure popularity, not safety.
4. The plugin only discovers skills. It never installs, loads or runs one, and
   skills are written by third parties under their own licenses.

Then offer one of these starting points and wait for the user's choice:

- "Find a skill for reviewing pull requests and compare the top three."
- "Is there an agent skill for Cloudflare Workers that supports Codex?"
- "Check what SkillX knows about a specific skill slug."

When the user picks one or describes their own need, follow the
`discover-skills` skill.
