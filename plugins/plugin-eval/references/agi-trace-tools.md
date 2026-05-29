# AGI Backend Trace Tools

PR #128 in `agi-inc/agi-backend` adds `server/scripts/trace_tool.py`, a single CLI for the trace-to-eval loop:

- inspect: `ls`, `view`, `html`, `diff`, `download`
- curate: `scenario new`, `tag`, `tag-interactive`, `build-eval`, `cases ls`, `cases show`
- replay: `replay-llm` for fast direct model calls, `replay` for `/get_action`
- analyze: `analyze`, `runs ls`, `runs show`, `runs annotate`
- preflight: `doctor`

## Credential Contract

The backend trace tool reads GCS traces through one of these paths:

- `GCP_KEY_BASE64`: base64-encoded service-account JSON with read-only GCS scope.
- `llmapi._get_gcs_token()`: existing internal token path.
- plugin wrapper `agi-trace-tool --auth gcloud`: supplies a temporary `llmapi._get_gcs_token()` shim that calls `gcloud auth print-access-token`.

The plugin wrapper also maps `PLUGIN_EVAL_GCS_KEY_B64` to `GCP_KEY_BASE64` for internal plugin-specific configuration.

Never write credentials into plugin manifests, marketplace entries, skill files, scenario files, or command output.

## Wrapper

Use `agi-trace-tool` when Codex is not already in the backend `server/` directory:

```bash
agi-trace-tool doctor --model-key agi-1-apex
agi-trace-tool inspect https://evals.agi.tech/traces/trace_abc --format markdown --html
agi-trace-tool --repo /Users/naman/Documents/agi/agi-backend ls --user user@example.com --limit 20
agi-trace-tool --auth gcloud download trace_abc --with-media
agi-trace-tool replay-llm --scenario downloads --model-key agi-1-apex --name baseline
```

The wrapper accepts raw trace IDs and full `evals.agi.tech/traces/trace_<id>?folder=...` links for `inspect`, `view`, `html`, `download`, `diff`, and `tag`; it normalizes them to the trace ID before calling the backend CLI.

`inspect` is the agent-friendly entrypoint: it downloads `trace.json`, optionally downloads media with `--with-media`, optionally renders `trace.html` with `--html`, and emits either structured JSON or Markdown with artifact paths and step summaries.

`--load-env` reads `server/.env` into the child process without printing values. Prefer explicit exported environment variables in automation, and do not have Codex invoke `--load-env` unless the user explicitly asks for that credential path.

## Recommended Loop

```bash
agi-trace-tool doctor --model-key agi-1-apex
agi-trace-tool inspect <evals-url> --format markdown --html
agi-trace-tool ls --user <email> --task "<task>" --limit 30
agi-trace-tool scenario new <scenario>
agi-trace-tool tag-interactive --scenario <scenario> --user <email> --task "<task>" --limit 20
agi-trace-tool build-eval --scenario <scenario>
agi-trace-tool replay-llm --scenario <scenario> --model-key agi-1-apex --name baseline --hypothesis "<baseline>"
agi-trace-tool analyze baseline --scenario <scenario> --by tool
```

Then tweak prompts or guide logic, run a named candidate, compare with `--diff baseline`, and annotate the run.
