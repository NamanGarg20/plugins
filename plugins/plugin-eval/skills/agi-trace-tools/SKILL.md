---
name: agi-trace-tools
description: "Use when working with agi-backend llmapi GCS traces: browsing recent traces, downloading or viewing a trace, rendering trace HTML, building trace eval scenarios, replaying cases through the direct LLM path or /get_action, analyzing named runs, or checking trace-tool credentials."
---

# AGI Trace Tools

Use this skill for the internal agi-backend trace workbench from PR #128.

The source of truth is the backend CLI:

```bash
cd /Users/naman/Documents/agi/agi-backend/server
uv run python scripts/trace_tool.py <command> ...
```

When the current shell is not already inside `agi-backend`, prefer the plugin wrapper:

```bash
agi-trace-tool <command> ...
```

The wrapper finds the backend checkout, maps `PLUGIN_EVAL_GCS_KEY_B64` to `GCP_KEY_BASE64`, and can fall back to `gcloud auth print-access-token` through the trace tool's llmapi-token path.

## First Step

Run doctor before downloading traces or replaying cases:

```bash
agi-trace-tool doctor --model-key agi-1-apex
```

Prefer credentials already exported in the shell. A `--load-env` option exists for user-run local workflows, but Codex should not invoke it unless the user explicitly asks to load `server/.env`:

```bash
agi-trace-tool --load-env doctor --model-key agi-1-apex
```

Do not print `.env` values, auth headers, or service account JSON. If auth fails, tell the user which credential source was missing.

## Credential Modes

- Base64 service account: set `GCP_KEY_BASE64`, or set `PLUGIN_EVAL_GCS_KEY_B64` and let the wrapper map it.
- Local developer auth: run `gcloud auth login`, then use the wrapper default `auto` mode or pass `--auth gcloud`.
- Existing backend path: if running the raw backend CLI, it supports `GCP_KEY_BASE64` or `llmapi._get_gcs_token()`.
- `/get_action` replay: pass `--auth-header "Bearer $AGENT_API_KEY"` and do not log the token.

## Command Routing

Use `inspect` first when the user asks what happened in one trace. Trace IDs may be passed as raw `trace_<id>` values or as full `https://evals.agi.tech/traces/trace_<id>?folder=...` links:

```bash
agi-trace-tool inspect <trace-id-or-evals-url> --format markdown --html
agi-trace-tool inspect <trace-id-or-evals-url> --format json --with-media --html
```

`inspect` downloads `trace.json`, optionally downloads media, optionally renders `trace.html`, and returns artifact paths plus a step/action summary.

Use lower-level inspection commands when you need a specific artifact or comparison:

```bash
agi-trace-tool ls --user <email> --limit 20
agi-trace-tool view trace_<id> --limit 80
agi-trace-tool html trace_<id> --open
agi-trace-tool download trace_<id> --with-media
agi-trace-tool diff trace_<a> trace_<b> --open
```

Use curation commands when the user wants an eval set:

```bash
agi-trace-tool scenario new <name>
agi-trace-tool tag-interactive --scenario <name> --user <email> --task "<task>" --limit 20
agi-trace-tool tag trace_<id> --scenario <name> --label regression --note "<why>"
agi-trace-tool tag trace_<id> --scenario <name> --label bad --desired '7=needs_confirmation({"content":"Confirm?"})'
agi-trace-tool build-eval --scenario <name>
agi-trace-tool cases ls --scenario <name>
agi-trace-tool cases show 'trace_<id>#7' --scenario <name>
```

Use direct LLM replay for fast prompt iteration:

```bash
agi-trace-tool replay-llm \
  --scenario <name> \
  --model-key agi-1-apex \
  --swap-system nothink \
  --name baseline \
  --hypothesis "<what this run tests>"
```

Use `/get_action` replay only after the LLM-level eval is useful:

```bash
agi-trace-tool replay \
  --scenario <name> \
  --base-url http://localhost:8889 \
  --auth-header "Bearer $AGENT_API_KEY" \
  --model-key agi-1-apex \
  --name integration-check
```

Analyze and record conclusions:

```bash
agi-trace-tool analyze <candidate> --scenario <name> --diff <baseline> --by tool
agi-trace-tool runs ls --scenario <name>
agi-trace-tool runs annotate <candidate> --scenario <name> --conclusion "<takeaway>"
```

## Workflow Shape

1. `doctor` to prove GCS and model-config are reachable.
2. `inspect` for a single trace, or `ls`, `view`, `html` for lower-level inspection.
3. `scenario new`, `tag` or `tag-interactive`, then `build-eval`.
4. `replay-llm` for prompt-only iterations.
5. `analyze --diff --by tool|label|trace|tool_actual`.
6. `runs annotate` with the conclusion.
7. `replay` against `/get_action` only when integration behavior is what matters.

## Output Expectations

- Lead with what command was run and whether it was inspection, curation, LLM replay, integration replay, or analysis.
- For trace downloads, report the output directory, not raw trace payloads.
- For eval runs, report tool-name match, strict match, desired-action matches, and the scenario/run names.
- Treat raw screenshots, prompts, trace payloads, auth headers, and service-account JSON as sensitive.

## References

- `../../references/agi-trace-tools.md`
