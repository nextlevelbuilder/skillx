#!/usr/bin/env python3
"""Validate plugin.json and mcp.json against the published Agent Plugins 1.0.0 JSON Schemas.

Needs the `jsonschema` package (Draft 2020-12). Schemas are downloaded from
agent-plugins.org unless --schema-dir points at local copies named
plugin.schema.json and mcp.schema.json.

Known discrepancy: OpenAI's submission guide puts `extensions.com.openai.auth` on
each remote server entry in mcp.json, but the published mcp.schema.json 1.0.0
does not allow `extensions` on a server (additionalProperties: false). OpenAI's
documented format wins for submission, so mcp.json is validated with that one
key removed and the removal is reported.
"""
import argparse
import copy
import json
import sys
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://agent-plugins.org/schemas/1.0.0/"


def load_schema(name, schema_dir):
    if schema_dir:
        return json.loads((Path(schema_dir) / name).read_text(encoding="utf-8"))
    with urllib.request.urlopen(BASE + name, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


def errors_for(schema, document):
    validator = jsonschema.Draft202012Validator(schema)
    return [f"{'/'.join(map(str, e.absolute_path)) or '(root)'}: {e.message}" for e in validator.iter_errors(document)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--schema-dir")
    args = parser.parse_args()
    failures = 0

    plugin = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
    problems = errors_for(load_schema("plugin.schema.json", args.schema_dir), plugin)
    print(f"plugin.json: {'valid' if not problems else 'INVALID'}")
    for problem in problems:
        print(f"  - {problem}")
    failures += len(problems)

    mcp_path = ROOT / "mcp.json"
    if mcp_path.exists():
        mcp = json.loads(mcp_path.read_text(encoding="utf-8"))
        stripped = copy.deepcopy(mcp)
        removed = [name for name, server in stripped.get("mcpServers", {}).items() if server.pop("extensions", None) is not None]
        problems = errors_for(load_schema("mcp.schema.json", args.schema_dir), stripped)
        print(f"mcp.json: {'valid' if not problems else 'INVALID'}")
        for name in removed:
            print(f"  note: ignored mcpServers.{name}.extensions (OpenAI auth settings; not in the 1.0.0 schema)")
        for problem in problems:
            print(f"  - {problem}")
        failures += len(problems)

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
