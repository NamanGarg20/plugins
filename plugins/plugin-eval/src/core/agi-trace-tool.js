import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const DEFAULT_BACKEND_ROOT = "/Users/naman/Documents/agi/agi-backend";
const TRACE_TOOL_RELATIVE = path.join("scripts", "trace_tool.py");
const TRACE_ID_RE = /^trace_[A-Za-z0-9_-]+$/;

export function usage() {
  return `Run the agi-backend trace_tool CLI from any workspace.

Usage:
  agi-trace-tool [wrapper options] <trace_tool command> [trace_tool args...]
  agi-trace-tool [wrapper options] inspect <trace-id-or-evals-url> [--format json|markdown] [--with-media] [--html]

Wrapper options:
  --repo <path>          agi-backend repo root or server directory
  --server <path>        server directory containing scripts/trace_tool.py
  --backend-root <path>  agi-backend repo root
  --auth <mode>          auto|base64|gcloud|existing (default: auto)
  --load-env            load server/.env into the child process without printing values
  --print-command       print the resolved command as JSON without running it
  --help                show this help

Credential behavior:
  - GCP_KEY_BASE64 is passed through.
  - PLUGIN_EVAL_GCS_KEY_B64 is mapped to GCP_KEY_BASE64 when GCP_KEY_BASE64 is unset.
  - auto mode falls back to gcloud auth print-access-token through an llmapi shim.

Agent workflow:
  inspect normalizes evals.agi.tech trace links, downloads trace.json, optionally
  downloads media/renders HTML, and emits structured artifact paths.
`;
}

export function parseWrapperArgs(argv) {
  const wrapper = {
    repo: null,
    server: null,
    backendRoot: null,
    auth: "auto",
    loadEnv: false,
    printCommand: false,
    help: false,
  };
  const traceArgs = [];
  let passthrough = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (passthrough) {
      traceArgs.push(arg);
      continue;
    }
    if (arg === "--") {
      passthrough = true;
    } else if (arg === "--repo") {
      wrapper.repo = argv[index + 1];
      index += 1;
    } else if (arg === "--server") {
      wrapper.server = argv[index + 1];
      index += 1;
    } else if (arg === "--backend-root") {
      wrapper.backendRoot = argv[index + 1];
      index += 1;
    } else if (arg === "--auth") {
      wrapper.auth = argv[index + 1] || "auto";
      index += 1;
    } else if (arg === "--load-env") {
      wrapper.loadEnv = true;
    } else if (arg === "--print-command") {
      wrapper.printCommand = true;
    } else if (arg === "--help" || arg === "-h") {
      wrapper.help = true;
    } else {
      traceArgs.push(arg);
    }
  }

  if (!["auto", "base64", "gcloud", "existing"].includes(wrapper.auth)) {
    throw new Error(`Unsupported --auth mode: ${wrapper.auth}`);
  }

  return { wrapper, traceArgs };
}

export function normalizeTraceIdentifier(value) {
  if (!value || typeof value !== "string") {
    return value;
  }
  if (TRACE_ID_RE.test(value)) {
    return value;
  }
  try {
    const parsed = new URL(value);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const tracePart = parts.find((part) => TRACE_ID_RE.test(part));
    if (tracePart) {
      return tracePart;
    }
  } catch {
    // Not a URL; fall through to regex extraction for pasted text.
  }
  const match = value.match(/trace_[A-Za-z0-9_-]+/);
  return match ? match[0] : value;
}

function normalizeTraceToolArgs(traceArgs) {
  if (traceArgs.length < 2) {
    return traceArgs;
  }
  const [command, ...rest] = traceArgs;
  const idArityByCommand = new Map([
    ["download", 1],
    ["view", 1],
    ["html", 1],
    ["diff", 2],
    ["tag", 1],
  ]);
  const idArity = idArityByCommand.get(command);
  if (!idArity) {
    return traceArgs;
  }

  let normalizedCount = 0;
  const normalizedRest = rest.map((arg) => {
    if (normalizedCount >= idArity || arg.startsWith("-")) {
      return arg;
    }
    normalizedCount += 1;
    return normalizeTraceIdentifier(arg);
  });
  return [command, ...normalizedRest];
}

function parseInspectArgs(traceArgs) {
  const [, rawId, ...rest] = traceArgs;
  if (!rawId) {
    throw new Error(`Missing trace id or evals URL.\n\n${usage()}`);
  }
  const options = {
    traceId: normalizeTraceIdentifier(rawId),
    format: "json",
    withMedia: false,
    html: false,
    limit: 20,
    outDir: null,
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--format") {
      options.format = rest[index + 1] || "json";
      index += 1;
    } else if (arg === "--with-media") {
      options.withMedia = true;
    } else if (arg === "--no-media") {
      options.withMedia = false;
    } else if (arg === "--html") {
      options.html = true;
    } else if (arg === "--no-html") {
      options.html = false;
    } else if (arg === "--limit") {
      options.limit = Number.parseInt(rest[index + 1] || "20", 10);
      index += 1;
    } else if (arg === "--out") {
      options.outDir = rest[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown inspect option: ${arg}`);
    }
  }

  if (!["json", "markdown"].includes(options.format)) {
    throw new Error("inspect --format must be json or markdown.");
  }
  if (!Number.isFinite(options.limit) || options.limit < 1) {
    throw new Error("inspect --limit must be a positive integer.");
  }

  return options;
}

function hasTraceTool(serverDir) {
  return fs.existsSync(path.join(serverDir, TRACE_TOOL_RELATIVE));
}

function resolveServerFromCandidate(candidate) {
  if (!candidate) {
    return null;
  }
  const resolved = path.resolve(candidate);
  if (hasTraceTool(resolved)) {
    return resolved;
  }
  const nestedServer = path.join(resolved, "server");
  if (hasTraceTool(nestedServer)) {
    return nestedServer;
  }
  return null;
}

function findServerFromCwd(cwd) {
  let current = path.resolve(cwd);
  while (true) {
    const direct = resolveServerFromCandidate(current);
    if (direct) {
      return direct;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function resolveTraceToolServerDir(wrapper, options = {}) {
  const candidates = [
    wrapper.server,
    wrapper.repo,
    wrapper.backendRoot,
    process.env.AGI_BACKEND_SERVER_DIR,
    process.env.AGI_BACKEND_DIR,
    findServerFromCwd(options.cwd || process.cwd()),
    DEFAULT_BACKEND_ROOT,
  ];

  for (const candidate of candidates) {
    const serverDir = resolveServerFromCandidate(candidate);
    if (serverDir) {
      return serverDir;
    }
  }

  throw new Error(
    "Could not find agi-backend trace_tool.py. Pass --repo <agi-backend> or set AGI_BACKEND_DIR.",
  );
}

function parseDotEnv(content) {
  const values = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) {
      continue;
    }
    const index = line.indexOf("=");
    const key = line.slice(0, index).trim().replace(/^export\s+/, "");
    let value = line.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      values[key] = value;
    }
  }
  return values;
}

async function loadServerEnv(env, serverDir) {
  const envPath = path.join(serverDir, ".env");
  if (!fs.existsSync(envPath)) {
    return { loaded: false, path: envPath };
  }
  const values = parseDotEnv(await fsPromises.readFile(envPath, "utf8"));
  for (const [key, value] of Object.entries(values)) {
    if (env[key] === undefined || env[key] === "") {
      env[key] = value;
    }
  }
  return { loaded: true, path: envPath };
}

async function createGcloudLlmapiShim() {
  const shimDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "agi-trace-gcloud-"));
  const shimPath = path.join(shimDir, "llmapi.py");
  await fsPromises.writeFile(
    shimPath,
    `import subprocess

def _get_gcs_token():
    return subprocess.check_output(["gcloud", "auth", "print-access-token"], text=True).strip()
`,
    "utf8",
  );
  return {
    shimDir,
    cleanup: async () => {
      await fsPromises.rm(shimDir, { recursive: true, force: true });
    },
  };
}

async function buildEnvironment(wrapper, serverDir, baseEnv) {
  const env = { ...baseEnv };
  const notes = [];
  const cleanupTasks = [];
  let authSource = "existing";

  if (wrapper.loadEnv) {
    const loaded = await loadServerEnv(env, serverDir);
    notes.push({
      type: "env-file",
      loaded: loaded.loaded,
      path: loaded.path,
    });
  }

  if (!env.GCP_KEY_BASE64 && env.PLUGIN_EVAL_GCS_KEY_B64) {
    env.GCP_KEY_BASE64 = env.PLUGIN_EVAL_GCS_KEY_B64;
    authSource = "PLUGIN_EVAL_GCS_KEY_B64->GCP_KEY_BASE64";
  } else if (env.GCP_KEY_BASE64) {
    authSource = "GCP_KEY_BASE64";
  }

  if (wrapper.auth === "base64" && !env.GCP_KEY_BASE64) {
    throw new Error("Auth mode base64 requires GCP_KEY_BASE64 or PLUGIN_EVAL_GCS_KEY_B64.");
  }

  if ((wrapper.auth === "gcloud" || (wrapper.auth === "auto" && !env.GCP_KEY_BASE64))) {
    const shim = await createGcloudLlmapiShim();
    env.PYTHONPATH = env.PYTHONPATH ? `${shim.shimDir}${path.delimiter}${env.PYTHONPATH}` : shim.shimDir;
    cleanupTasks.push(shim.cleanup);
    authSource = "gcloud";
  }

  return { env, authSource, notes, cleanupTasks };
}

export async function buildTraceToolInvocation(argv, options = {}) {
  const { wrapper, traceArgs } = parseWrapperArgs(argv);
  if (wrapper.help) {
    return { help: true };
  }
  if (traceArgs.length === 0) {
    throw new Error(`Missing trace_tool command.\n\n${usage()}`);
  }
  const normalizedTraceArgs = normalizeTraceToolArgs(traceArgs);

  const serverDir = resolveTraceToolServerDir(wrapper, options);
  const { env, authSource, notes, cleanupTasks } = await buildEnvironment(
    wrapper,
    serverDir,
    options.env || process.env,
  );
  const command = [
    process.env.TRACE_TOOL_UV_BIN || "uv",
    "run",
    "python",
    "scripts/trace_tool.py",
    ...normalizedTraceArgs,
  ];

  const uvBin = process.env.TRACE_TOOL_UV_BIN || "uv";
  if (traceArgs[0] === "inspect") {
    const inspect = parseInspectArgs(traceArgs);
    const outDir = path.resolve(
      inspect.outDir || path.join(serverDir, "tests", "trace_workspace", inspect.traceId),
    );
    const htmlPath = path.join(outDir, "trace.html");
    return {
      inspect: {
        ...inspect,
        outDir,
        traceJsonPath: path.join(outDir, "trace.json"),
        sourcePath: path.join(outDir, "source.txt"),
        mediaDir: path.join(outDir, "media"),
        htmlPath,
        downloadCommand: [
          uvBin,
          "run",
          "python",
          "scripts/trace_tool.py",
          "download",
          inspect.traceId,
          "--out",
          outDir,
          ...(inspect.withMedia ? ["--with-media"] : []),
        ],
        htmlCommand: [
          uvBin,
          "run",
          "python",
          "scripts/trace_tool.py",
          "html",
          inspect.traceId,
          "--out",
          htmlPath,
          "--no-images",
        ],
      },
      serverDir,
      env,
      authSource,
      notes,
      cleanupTasks,
      printCommand: wrapper.printCommand,
    };
  }

  return {
    command,
    serverDir,
    env,
    authSource,
    notes,
    cleanupTasks,
    printCommand: wrapper.printCommand,
  };
}

function observationList(trace) {
  const out = [];
  if (Array.isArray(trace.observations)) {
    out.push(...trace.observations);
  }
  for (const key of ["spans", "events", "steps"]) {
    if (Array.isArray(trace[key])) {
      out.push(...trace[key]);
    }
  }
  return out;
}

function actionFromObservation(observation) {
  const metadata = observation?.metadata && typeof observation.metadata === "object" ? observation.metadata : {};
  const output = observation?.output !== undefined ? observation.output : metadata.output;
  if (typeof output === "string") {
    return output.replace(/\s+/g, " ").trim();
  }
  if (output && typeof output === "object") {
    for (const key of ["action", "action_command", "command"]) {
      if (typeof output[key] === "string") {
        return output[key].replace(/\s+/g, " ").trim();
      }
    }
    try {
      return JSON.stringify(output).slice(0, 500);
    } catch {
      return "";
    }
  }
  return "";
}

function summarizeTrace(trace, inspect) {
  const metadata = trace.metadata && typeof trace.metadata === "object" ? trace.metadata : {};
  const observations = observationList(trace);
  const steps = [];
  for (const [index, observation] of observations.entries()) {
    const name = String(observation?.name || observation?.type || "?");
    const normalizedName = name.toLowerCase();
    const isStep = (
      normalizedName === "step" ||
      normalizedName.startsWith("step_") ||
      normalizedName === "get_action" ||
      normalizedName === "action_pipeline" ||
      observation?.type === "step"
    );
    if (!isStep) {
      continue;
    }
    const stepMetadata = observation.metadata && typeof observation.metadata === "object"
      ? observation.metadata
      : {};
    steps.push({
      index,
      name,
      agent: stepMetadata.agent || "",
      duration_ms: observation.duration_ms || null,
      action: actionFromObservation(observation),
    });
    if (steps.length >= inspect.limit) {
      break;
    }
  }

  return {
    trace_id: trace.id || trace.trace_id || inspect.traceId,
    session_id: metadata.session_id || trace.session_id || "",
    model: metadata.model || trace.model || "",
    task_prompt: metadata.task_prompt || trace.task_prompt || "",
    user_id: metadata.user_id || "",
    started: trace.timestamp || trace.startTime || "",
    n_observations: observations.length,
    steps,
  };
}

async function runChild(command, { cwd, env }) {
  let stdout = "";
  let stderr = "";
  const child = spawn(command[0], command.slice(1), {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const exitCode = await new Promise((resolve) => {
    child.on("close", (code) => resolve(code || 0));
    child.on("error", (error) => {
      stderr += error.message;
      resolve(1);
    });
  });
  return { exitCode, stdout, stderr };
}

function renderInspectMarkdown(payload) {
  const escapeCell = (value) => String(value || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    "# AGI Trace Inspection",
    "",
    `- Trace: \`${payload.trace.trace_id}\``,
    `- Session: \`${payload.trace.session_id || "(unknown)"}\``,
    `- User: \`${payload.trace.user_id || "(unknown)"}\``,
    `- Model: \`${payload.trace.model || "(unknown)"}\``,
    `- Task: ${payload.trace.task_prompt || "(none)"}`,
    `- Observations: ${payload.trace.n_observations}`,
    "",
    "## Artifacts",
    "",
    `- trace.json: \`${payload.artifacts.trace_json}\``,
  ];
  if (payload.artifacts.source) {
    lines.push(`- source.txt: \`${payload.artifacts.source}\``);
  }
  if (payload.artifacts.media_dir) {
    lines.push(`- media: \`${payload.artifacts.media_dir}\``);
  }
  if (payload.artifacts.html) {
    lines.push(`- HTML: \`${payload.artifacts.html}\``);
  }
  lines.push("", "## Steps", "", "| # | Name | Agent | Action |", "|---:|---|---|---|");
  for (const step of payload.steps) {
    lines.push(
      `| ${step.index} | ${escapeCell(step.name)} | ${escapeCell(step.agent)} | ${escapeCell(step.action)} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

async function runInspect(invocation) {
  const inspect = invocation.inspect;
  const download = await runChild(inspect.downloadCommand, {
    cwd: invocation.serverDir,
    env: invocation.env,
  });
  if (download.exitCode !== 0) {
    process.stderr.write(download.stderr || download.stdout);
    return download.exitCode;
  }

  let htmlResult = null;
  if (inspect.html) {
    htmlResult = await runChild(inspect.htmlCommand, {
      cwd: invocation.serverDir,
      env: invocation.env,
    });
    if (htmlResult.exitCode !== 0) {
      process.stderr.write(htmlResult.stderr || htmlResult.stdout);
      return htmlResult.exitCode;
    }
  }

  const trace = JSON.parse(await fsPromises.readFile(inspect.traceJsonPath, "utf8"));
  const summary = summarizeTrace(trace, inspect);
  const payload = {
    kind: "agi-trace-inspection",
    trace: {
      trace_id: summary.trace_id,
      session_id: summary.session_id,
      model: summary.model,
      task_prompt: summary.task_prompt,
      user_id: summary.user_id,
      started: summary.started,
      n_observations: summary.n_observations,
    },
    artifacts: {
      trace_json: inspect.traceJsonPath,
      source: fs.existsSync(inspect.sourcePath) ? inspect.sourcePath : null,
      media_dir: inspect.withMedia && fs.existsSync(inspect.mediaDir) ? inspect.mediaDir : null,
      html: inspect.html && fs.existsSync(inspect.htmlPath) ? inspect.htmlPath : null,
    },
    steps: summary.steps,
    commands: {
      download: inspect.downloadCommand,
      html: inspect.html ? inspect.htmlCommand : null,
    },
  };

  if (inspect.format === "markdown") {
    process.stdout.write(renderInspectMarkdown(payload));
  } else {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  }
  return 0;
}

export async function runAgiTraceTool(argv, options = {}) {
  const invocation = await buildTraceToolInvocation(argv, options);
  if (invocation.help) {
    process.stdout.write(usage());
    return 0;
  }

  if (invocation.printCommand) {
    const commandPayload = invocation.inspect
      ? {
          serverDir: invocation.serverDir,
          inspect: {
            traceId: invocation.inspect.traceId,
            downloadCommand: invocation.inspect.downloadCommand,
            htmlCommand: invocation.inspect.html ? invocation.inspect.htmlCommand : null,
          },
          authSource: invocation.authSource,
          notes: invocation.notes,
        }
      : {
          serverDir: invocation.serverDir,
          command: invocation.command,
          authSource: invocation.authSource,
          notes: invocation.notes,
        };
    process.stdout.write(
      `${JSON.stringify(commandPayload, null, 2)}\n`,
    );
    await Promise.all(invocation.cleanupTasks.map((cleanup) => cleanup()));
    return 0;
  }

  if (invocation.inspect) {
    const exitCode = await runInspect(invocation);
    await Promise.all(invocation.cleanupTasks.map((cleanup) => cleanup()));
    return exitCode;
  }

  const child = spawn(invocation.command[0], invocation.command.slice(1), {
    cwd: invocation.serverDir,
    env: invocation.env,
    stdio: "inherit",
  });

  const exitCode = await new Promise((resolve) => {
    child.on("close", (code) => resolve(code || 0));
    child.on("error", (error) => {
      console.error(error.message);
      resolve(1);
    });
  });

  await Promise.all(invocation.cleanupTasks.map((cleanup) => cleanup()));
  return exitCode;
}
