// Local plane: tools that touch this machine. Spawn portable mockzilla
// servers, stop them, mock single endpoints into a managed static dir,
// peek at OpenAPI specs, and call HTTP URLs.

import { exec as execCb, spawn } from "node:child_process";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { MOCKZILLA_VERSION, resolveMockzilla } from "./install.js";
import { briefError, shellEscape, versionAtLeast } from "./util.js";

const exec = promisify(execCb);

const READY_TIMEOUT_MS = 30_000;

// --errors parsed but never reached the percentile table before this
// release, so an older CLI accepts the flag and injects nothing.
const ERRORS_MIN_VERSION = "2.8.17";

// meta.json carries a static response's status and headers. An older
// CLI has no such convention and serves the file as a literal asset.
const META_MIN_VERSION = "2.8.20";

// mockzilla generate, which runs the built-in mockzilla-codegen.
const GENERATE_MIN_VERSION = "2.11.0";

// Where mock_endpoint persists static endpoints. The whole tree under
// MOCKS_ROOT is owned by the bridge; users can blow it away with
// `rm -rf ~/.cache/mockzilla-mcp/mocks` to reset.
const MOCKS_ROOT = path.join(homedir(), ".cache", "mockzilla-mcp", "mocks");
// mockzilla's multi-service layout: each services/<name>/ mounts at /<name>.
const MOCKS_SERVICES_DIR = path.join(MOCKS_ROOT, "services");

const ALLOWED_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

// In-flight portable processes keyed by PID. Entries carry a `kind`
// tag — "adhoc" (started via serve_locally with user-supplied input)
// or "managed" (started by mock_endpoint, points at MOCKS_ROOT). The
// two are mutually exclusive: only one server runs at a time, and
// each tool refuses if the wrong kind is up.
const localServers = new Map();
let starting = false;

// Sticky port for the managed (mock_endpoint) server. mockzilla's
// default is 2200; we try that first, then keep whatever port we
// actually got bound across all subsequent restarts in this bridge
// session. Without this, every mock_endpoint call lands on a fresh
// kernel-picked port and the user's terminal curls go stale.
const MANAGED_DEFAULT_PORT = parseInt(
  process.env.MOCKZILLA_MANAGED_PORT || "2200",
  10,
);
let lastManagedPort = null;

// Opt-in from serve_locally, kept so a managed-server restart does not drop it.
let allowPrivateUpstreams = false;

export async function serveLocally(args) {
  const inputs = normaliseInputs(args.input);
  if (inputs.length === 0) {
    throw new Error("`input` must be a non-empty string or array of strings");
  }
  const extraArgs = serviceFlagArgs(args, inputs);

  if (args.errors !== undefined) await assertErrorsSupported();

  refuseIfBusy("adhoc");
  allowPrivateUpstreams = args.allow_private_upstreams === true;

  // Prefer the standard mockzilla port so terminal curls are
  // memorable; fall back to OS-picked if it's busy. Agent-supplied
  // port (including 0 for explicit kernel-pick) overrides.
  let port;
  if (Number.isInteger(args.port)) {
    port = args.port;
  } else if (
    Number.isInteger(MANAGED_DEFAULT_PORT) &&
    MANAGED_DEFAULT_PORT > 0 &&
    (await isPortFree(MANAGED_DEFAULT_PORT))
  ) {
    port = MANAGED_DEFAULT_PORT;
  } else {
    port = 0;
  }

  let stamp;
  try {
    stamp = await spawnPortable({ inputs, port, kind: "adhoc", extraArgs });
  } catch (err) {
    // Port was free at probe time but bind failed (race) — retry on
    // OS-picked. Only retry once, only when we chose the port ourselves.
    if (port === MANAGED_DEFAULT_PORT && !Number.isInteger(args.port)) {
      stamp = await spawnPortable({ inputs, port: 0, kind: "adhoc", extraArgs });
    } else {
      throw err;
    }
  }
  return {
    pid: stamp.pid,
    port: stamp.port,
    url: stamp.url,
    services: stamp.services,
    via: stamp.via,
    // Without these the agent guesses a path from the spec's filename
    // and gets a 404. Mounts are prefixes, so the spec's own paths are
    // not callable URLs on their own.
    ...(await exampleEndpoints(inputs, stamp)),
    admin: adminUrls(stamp.port),
    stop_with: "Call stop_locally with no arguments to shut this down.",
  };
}

export async function stopLocally() {
  if (localServers.size === 0) {
    return { stopped: false, reason: "No mockzilla server is running." };
  }
  const [pid, entry] = localServers.entries().next().value;
  entry.child.kill("SIGTERM");
  await new Promise((resolve) => entry.child.once("exit", resolve));
  localServers.delete(pid);
  if (entry.kind === "managed") lastManagedPort = null;
  return { stopped: true, pid, kind: entry.kind };
}

export async function mockEndpoint(args) {
  const method = String(args.method || "GET").toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new Error(`Unsupported method: ${method}`);
  }
  const rawPath = args.path;
  if (typeof rawPath !== "string" || !rawPath.startsWith("/")) {
    throw new Error("`path` must be a string starting with /");
  }

  const segments = rawPath.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error("`path` must include at least one segment after /");
  }
  const service = segments[0];
  const subPath = segments.slice(1);

  const meta = buildMeta(args);
  // A meta.json the engine rejects takes its whole service down with
  // it, so validate before anything is written, not after.
  if (meta) await assertMetaSupported();

  // Omitting the body alongside a status writes meta.json on its own,
  // which the engine serves as a response with no body: the only way
  // to express 204 or 304.
  const bodyless = meta !== null && args.response === undefined;
  const response =
    args.response !== undefined && args.response !== null ? args.response : {};
  const contentType =
    typeof args.content_type === "string"
      ? args.content_type
      : typeof response === "string"
        ? "text/plain"
        : "application/json";
  const ext = extensionFor(contentType);

  refuseIfBusy("managed");
  await moveLegacyMocks();

  // Write the file BEFORE (re)starting the server. Empty MOCKS_ROOT
  // would cause mockzilla to bail with "no specs found"; we want at
  // least the just-written endpoint to be present on first launch.
  const dir = path.join(
    MOCKS_SERVICES_DIR,
    service,
    ...subPath,
    method.toLowerCase(),
  );
  const file = bodyless ? null : path.join(dir, `index.${ext}`);
  await mkdir(dir, { recursive: true });
  if (file) {
    const body =
      typeof response === "string"
        ? response
        : JSON.stringify(response, null, 2);
    await writeFile(file, body);
  } else {
    // A leftover body from an earlier call would keep being served.
    await rm(path.join(dir, `index.${ext}`), { force: true });
  }
  const metaFile = path.join(dir, "meta.json");
  if (meta) {
    await writeFile(metaFile, JSON.stringify(meta, null, 2));
  } else {
    await rm(metaFile, { force: true });
  }

  // Restart-on-write: portable mode does NOT hot-reload new files into
  // the spec set, so we kill the running managed server (if any) and
  // start fresh pointing at MOCKS_ROOT. ~1s round trip.
  await killManaged();
  const stamp = await spawnManagedServer();

  const url = `${stamp.url.replace(/\/$/, "")}/${service}${
    subPath.length > 0 ? "/" + subPath.join("/") : ""
  }`;
  const hasPlaceholder = /\{[^}]+\}/.test(rawPath);

  return {
    method,
    path: rawPath,
    service,
    url,
    status: meta?.status ?? 200,
    headers: meta?.headers ?? null,
    file_path: file,
    meta_path: meta ? metaFile : null,
    server_url: stamp.url,
    admin: adminUrls(stamp.port),
    notes: hasPlaceholder
      ? `Path contains placeholder(s) like {id}; ALL values share this response. ` +
        `For per-value responses, call mock_endpoint with literal values ` +
        `(e.g. ${rawPath.replace(/\{[^}]+\}/g, "123")}).`
      : null,
  };
}

export async function listMockEndpoints() {
  const endpoints = [];
  await moveLegacyMocks();
  const rootStat = await stat(MOCKS_SERVICES_DIR).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    return {
      endpoints: [],
      count: 0,
      server_url: managedServerUrl(),
      ui_url: managedServerUiUrl(),
      notes:
        "No mocks have been created yet. Use mock_endpoint to add one.",
    };
  }

  const services = await readdir(MOCKS_SERVICES_DIR, { withFileTypes: true });
  for (const svc of services) {
    if (!svc.isDirectory()) continue;
    await collectEndpoints(
      path.join(MOCKS_SERVICES_DIR, svc.name),
      svc.name,
      [],
      endpoints,
    );
  }

  const serverUrl = managedServerUrl();
  return {
    endpoints,
    count: endpoints.length,
    server_url: serverUrl,
    ui_url: managedServerUiUrl(),
    notes: serverUrl
      ? `Open ${managedServerUiUrl()} for the mockzilla UI ` +
        `(grouped by service, request inspection, response config).`
      : "No managed server is currently running. The next mock_endpoint " +
        "call will start one.",
  };
}

export async function clearMockEndpoints() {
  // Kill the managed server first so it's not holding file handles
  // when we delete its tree out from under it.
  const wasRunning = await killManaged();
  await rm(MOCKS_ROOT, { recursive: true, force: true });
  lastManagedPort = null;
  return {
    cleared: true,
    server_was_running: wasRunning,
    notes:
      "All mocks deleted. Managed server stopped. Next mock_endpoint " +
      "call will create a fresh server.",
  };
}

// Mocks used to live under static/, which mockzilla serves as one service at
// /static, so every returned URL was off by that prefix. Move them once.
async function moveLegacyMocks() {
  const legacy = path.join(MOCKS_ROOT, "static");
  const legacyStat = await stat(legacy).catch(() => null);
  if (!legacyStat?.isDirectory()) return;
  if (await stat(MOCKS_SERVICES_DIR).catch(() => null)) return;
  await killManaged();
  await rename(legacy, MOCKS_SERVICES_DIR);
}

async function collectEndpoints(dir, service, pathSegs, out) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const childDir = path.join(dir, e.name);
    if (ALLOWED_METHODS.has(e.name.toUpperCase())) {
      const childEntries = await readdir(childDir, {
        withFileTypes: true,
      }).catch(() => []);
      const idx = childEntries.find(
        (ce) => ce.isFile() && ce.name.startsWith("index."),
      );
      // meta.json alone is a real endpoint: a response with no body.
      const hasMeta = childEntries.some(
        (ce) => ce.isFile() && ce.name === "meta.json",
      );
      if (idx || hasMeta) {
        const meta = hasMeta
          ? await readMeta(path.join(childDir, "meta.json"))
          : null;
        out.push({
          method: e.name.toUpperCase(),
          service,
          path: "/" + [service, ...pathSegs].join("/"),
          status: meta?.status ?? 200,
          ...(meta?.headers ? { headers: meta.headers } : {}),
          ...(idx ? {} : { body: null }),
          file: idx ? path.join(childDir, idx.name) : null,
        });
      }
    } else {
      await collectEndpoints(childDir, service, [...pathSegs, e.name], out);
    }
  }
}

async function readMeta(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// The running server, whichever tool started it. The history and
// replay APIs are on the same origin as the mocks.
export function runningServer() {
  if (localServers.size === 0) return null;
  const [pid, entry] = localServers.entries().next().value;
  return {
    pid,
    url: entry.url,
    kind: entry.kind,
    services: entry.services ?? [],
  };
}

function managedServerUrl() {
  if (localServers.size === 0) return null;
  const [, entry] = localServers.entries().next().value;
  return entry.kind === "managed" ? entry.url : null;
}

function managedServerUiUrl() {
  const url = managedServerUrl();
  return url ? url.replace(/\/$/, "") + "/" : null;
}

export async function callEndpoint(args) {
  const url = args.url;
  if (typeof url !== "string" || url.length === 0) {
    throw new Error("`url` must be a non-empty string");
  }
  const method = (args.method || "GET").toUpperCase();
  const headers = args.headers && typeof args.headers === "object" ? args.headers : {};
  const body = args.body;

  // Default to localhost-only to keep this tool firmly in the local
  // plane. Users who want to call an arbitrary URL can pass
  // `allow_remote: true`, but we want the agent to think twice — the
  // bridge isn't a general-purpose HTTP client.
  if (!args.allow_remote && !isLocalhost(url)) {
    throw new Error(
      `Refusing to call ${url}: only localhost URLs by default. ` +
        `Pass allow_remote: true to override.`,
    );
  }

  const init = { method, headers };
  if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
      init.headers = {
        ...headers,
        "Content-Type": typeof body === "string" ? "text/plain" : "application/json",
      };
    }
  }

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  let res;
  try {
    res = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    throw new Error(`request failed: ${err.message}`);
  } finally {
    clearTimeout(t);
  }

  const text = await res.text();
  const truncated = text.length > 4000;
  const bodyOut = truncated ? `${text.slice(0, 4000)}…` : text;
  let parsed = null;
  if (!truncated) {
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON; bodyOut is the text */
    }
  }

  return {
    status: res.status,
    status_text: res.statusText,
    headers: Object.fromEntries(res.headers),
    body: parsed ?? bodyOut,
    truncated,
  };
}

export async function info(args) {
  return await runInfo(args.input);
}

async function runInfo(input) {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("`input` must be a non-empty string");
  }
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }
  const [cmd, ...prefix] =
    resolved.type === "binary" ? [resolved.path] : resolved.invocation;
  const cmdline = [cmd, ...prefix, "info", input].map(shellEscape).join(" ");
  try {
    const { stdout } = await exec(cmdline);
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(briefError((err.stderr && err.stderr.trim()) || err.message));
  }
}

const LINT_DEFECTS_MAX = 50;

export async function lint(args) {
  if (typeof args.input !== "string" || args.input.length === 0) {
    throw new Error("`input` must be a non-empty string");
  }
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }
  const base = resolved.type === "binary" ? [resolved.path] : resolved.invocation;
  if (!(await cliHasCommand(base, resolved, "lint"))) {
    throw new Error(
      `mockzilla ${resolved.version} (${resolved.source}) has no lint ` +
        `command. It needs ${MOCKZILLA_VERSION} or newer: upgrade the ` +
        "installed CLI, or call install_cli if it came from the bridge cache.",
    );
  }
  const cmdline = [...base, "lint", "--format", "json", args.input].map(shellEscape).join(" ");

  let stdout;
  try {
    ({ stdout } = await exec(cmdline));
  } catch (err) {
    // Exit 1 with a JSON report on stdout means defects, not a failure.
    if (!(err.stdout || "").trimStart().startsWith("{")) {
      throw new Error(briefError((err.stderr && err.stderr.trim()) || err.message));
    }
    stdout = err.stdout;
  }

  const defects = JSON.parse(stdout).defects ?? [];
  return {
    clean: defects.length === 0,
    defect_count: defects.length,
    defects: defects.slice(0, LINT_DEFECTS_MAX),
    truncated: defects.length > LINT_DEFECTS_MAX,
  };
}

const DIAGNOSTICS_MAX = 50;
const RUNTIME_MODULE = "github.com/mockzilla/mockzilla-codegen";
const GENERATE_MODES = new Set(["write", "dry_run", "check"]);

export async function generate(args) {
  const dir = args.dir;
  if (typeof dir !== "string" || !path.isAbsolute(dir)) {
    throw new Error("`dir` must be an absolute path to the folder to generate in");
  }
  const dirStat = await stat(dir).catch(() => null);
  if (!dirStat?.isDirectory()) throw new Error(`\`dir\` is not a folder: ${dir}`);
  const mode = args.mode ?? "write";
  if (!GENERATE_MODES.has(mode)) {
    throw new Error("`mode` must be one of write, dry_run, check");
  }
  for (const key of ["spec", "config", "output", "package"]) {
    if (args[key] !== undefined && (typeof args[key] !== "string" || args[key] === "")) {
      throw new Error(`\`${key}\` must be a non-empty string`);
    }
  }
  if (args.server !== undefined && args.server !== false && (typeof args.server !== "string" || args.server === "")) {
    throw new Error("`server` must be a framework name, or false to leave the server out");
  }
  for (const key of ["client", "mcp", "strict"]) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") {
      throw new Error(`\`${key}\` must be a boolean`);
    }
  }

  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }
  const base = resolved.type === "binary" ? [resolved.path] : resolved.invocation;
  if (!(await cliHasCommand(base, resolved, "generate"))) {
    throw new Error(
      `mockzilla ${resolved.version} (${resolved.source}) has no generate ` +
        `command. It needs ${GENERATE_MIN_VERSION} or newer: upgrade the ` +
        "installed CLI, or call install_cli if it came from the bridge cache.",
    );
  }

  // -v in write mode is only for the table of files; info diagnostics are counted, not listed.
  const cliArgs = ["generate", { write: "-v", dry_run: "-dry-run", check: "-check" }[mode]];
  if (args.config) cliArgs.push("-c", args.config);
  if (args.strict) cliArgs.push("-strict");
  if (typeof args.server === "string") cliArgs.push("-server", args.server);
  if (args.server === false) cliArgs.push("-no-server");
  if (args.client !== undefined) cliArgs.push(args.client ? "-client" : "-no-client");
  if (args.mcp !== undefined) cliArgs.push(args.mcp ? "-mcp" : "-no-mcp");
  if (args.output) cliArgs.push("-o", args.output);
  if (args.package) cliArgs.push("-package", args.package);
  if (args.spec) cliArgs.push(args.spec);

  const cmdline = [...base, ...cliArgs].map(shellEscape).join(" ");
  let stdout;
  let stderr;
  let exitCode = 0;
  try {
    ({ stdout, stderr } = await exec(cmdline, { cwd: dir, maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    if (typeof err.code !== "number") throw new Error(briefError(err.message));
    ({ stdout = "", stderr = "" } = err);
    exitCode = err.code;
  }

  const diagnostics = parseDiagnostics(stderr);
  const files = parseFileTable(stdout);
  const stale = mode === "check" ? parseStale(stdout) : [];
  // Exit 1 with nothing to show is a failure of the run itself, such as an unreadable spec or a bad config.
  if (exitCode !== 0 && !diagnostics.length && !files.length && !stale.length) {
    throw new Error(briefError(stderr.trim() || stdout.trim() || `mockzilla generate exited ${exitCode}`));
  }

  const count = (severity) => diagnostics.filter((d) => d.severity === severity).length;
  const listed = diagnostics.filter((d) => d.severity !== "info");
  const goMod = mode === "write" ? await findGoMod(dir) : null;
  return {
    dir,
    mode,
    ok: exitCode === 0,
    ...(mode === "check" ? { up_to_date: exitCode === 0, stale } : { files }),
    errors: count("error"),
    warnings: count("warning"),
    info: count("info"),
    diagnostics: listed.slice(0, DIAGNOSTICS_MAX),
    truncated: listed.length > DIAGNOSTICS_MAX,
    ...(goMod ? { go_mod: goMod } : {}),
    notes: generateNotes(mode, exitCode, goMod),
  };
}

const commandSupport = new Map();

// Older CLIs read an unknown subcommand as a path to serve, which can
// start a server instead of failing, so check the usage text first.
async function cliHasCommand(base, resolved, name) {
  const key = `${resolved.source}:${resolved.version}`;
  if (!commandSupport.has(key)) {
    const { stdout } = await exec([...base, "--help"].map(shellEscape).join(" "));
    commandSupport.set(key, stdout);
  }
  return new RegExp(`^\\s*mockzilla ${name} `, "m").test(commandSupport.get(key));
}

// Each line is file:line:col: severity code: message [pointer], every place optional.
function parseDiagnostics(stderr) {
  const out = [];
  for (const line of stderr.split("\n")) {
    const m = line.match(/^(?:(.*?)(?::(\d+):(\d+))?: )?(error|warning|info) ([\w-]+): (.*?)(?: \[([^\]]*)\])?$/);
    if (!m) continue;
    const [, file, row, col, severity, code, message, pointer] = m;
    out.push({
      severity,
      code,
      message,
      ...(file ? { file } : {}),
      ...(row ? { line: Number(row), col: Number(col) } : {}),
      ...(pointer ? { pointer } : {}),
    });
  }
  return out;
}

// The table -v and -dry-run print: FILE PACKAGE PARTS ACTION, columns padded with spaces.
function parseFileTable(stdout) {
  const lines = stdout.split("\n");
  const header = lines.findIndex((l) => /^FILE\s+PACKAGE\s+PARTS\s+ACTION\s*$/.test(l));
  if (header === -1) return [];
  const starts = ["PACKAGE", "PARTS", "ACTION"].map((h) => lines[header].indexOf(h));
  return lines
    .slice(header + 1)
    .filter((l) => l.trim())
    .map((l) => {
      const cell = (from, to) => l.slice(from, to).trim();
      const parts = cell(starts[1], starts[2]);
      return {
        file: cell(0, starts[0]),
        package: cell(starts[0], starts[1]),
        parts: parts ? parts.split(",") : [],
        action: cell(starts[2]),
      };
    });
}

function parseStale(stdout) {
  return stdout
    .split("\n")
    .map((l) => l.match(/^\s+(.+): (missing|differs)$/))
    .filter(Boolean)
    .map(([, file, reason]) => ({ file, reason }));
}

// Generated code imports the generator's runtime package, so the module has to require it.
async function findGoMod(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const file = path.join(d, "go.mod");
    const text = await readFile(file, "utf8").catch(() => null);
    if (text !== null) {
      const requires = new RegExp(`^\\s*(require\\s+)?${RUNTIME_MODULE.replace(/\./g, "\\.")}\\s+v`, "m");
      return { path: file, requires_runtime: requires.test(text) };
    }
    if (path.dirname(d) === d) return null;
  }
}

function generateNotes(mode, exitCode, goMod) {
  if (mode === "check") {
    return exitCode === 0
      ? "Every generated file matches a new run. Scaffold files are not checked: they are the user's once written."
      : "Some generated files are missing or differ from a new run. Call generate with mode write to bring them up to date.";
  }
  const failed =
    exitCode === 0
      ? ""
      : "The run failed on the diagnostics above. Files are written even so, apart from a dry run. ";
  if (mode === "dry_run") return `${failed}Nothing was written. Call again with mode write to write these files.`;
  let module;
  if (!goMod) {
    module =
      "No go.mod was found here or above. The generated code is Go and imports " +
      `${RUNTIME_MODULE}/pkg/runtime, so it needs a module: \`go mod init <module>\`, then \`go mod tidy\`.`;
  } else if (!goMod.requires_runtime) {
    module =
      `${goMod.path} does not require ${RUNTIME_MODULE} yet, and the generated code imports its ` +
      "runtime package. Run `go mod tidy` in the module.";
  } else {
    module = `${goMod.path} already requires ${RUNTIME_MODULE}.`;
  }
  return (
    `${failed}${module} If the build stops on \`undefined: runtime.SupportsGeneratorV1\`, ` +
    `the runtime in go.mod is older than the generator: \`go get ${RUNTIME_MODULE}@latest\`. ` +
    "Run go build to confirm the code compiles. Read the docs under codegen/ for config keys and what each part generates."
  );
}

// Cache for simplified specs when the caller didn't pass an output
// path. Lives under the bridge's own cache so users can wipe it with
// `rm -rf ~/.cache/mockzilla-mcp/simplified`.
const SIMPLIFIED_DIR = path.join(
  homedir(),
  ".cache",
  "mockzilla-mcp",
  "simplified",
);

export async function simplify(args) {
  const input = args.input;
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("`input` must be a non-empty string (spec path or URL)");
  }
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }

  const cliArgs = ["simplify"];

  // --optional N is mutually exclusive with the --optional-min/-max
  // pair. Reject mixed inputs at the boundary so the CLI doesn't have
  // to.
  const hasOptional = Number.isInteger(args.optional);
  const hasMin = Number.isInteger(args.optional_min);
  const hasMax = Number.isInteger(args.optional_max);
  if (hasOptional && (hasMin || hasMax)) {
    throw new Error(
      "Pass either `optional` OR (`optional_min` + `optional_max`), not both.",
    );
  }
  if (hasMin !== hasMax) {
    throw new Error(
      "`optional_min` and `optional_max` must be supplied together.",
    );
  }
  if (hasOptional) {
    if (args.optional < 0) {
      throw new Error("`optional` must be >= 0");
    }
    cliArgs.push("--optional", String(args.optional));
  } else if (hasMin) {
    if (args.optional_min < 0 || args.optional_max < args.optional_min) {
      throw new Error(
        "`optional_min` must be >= 0 and `optional_max` >= optional_min",
      );
    }
    cliArgs.push("--optional-min", String(args.optional_min));
    cliArgs.push("--optional-max", String(args.optional_max));
  }

  if (typeof args.config === "string" && args.config) {
    cliArgs.push("--config", args.config);
  }

  const output =
    typeof args.output === "string" && args.output
      ? args.output
      : path.join(
          SIMPLIFIED_DIR,
          `${baseName(input)}-${Date.now()}${extFor(input)}`,
        );
  await mkdir(path.dirname(output), { recursive: true });
  cliArgs.push("--output", output, input);

  const [cmd, ...prefix] =
    resolved.type === "binary" ? [resolved.path] : resolved.invocation;
  const cmdline = [cmd, ...prefix, ...cliArgs].map(shellEscape).join(" ");
  try {
    await exec(cmdline);
  } catch (err) {
    throw new Error(briefError((err.stderr && err.stderr.trim()) || err.message));
  }
  const s = await stat(output);
  return {
    input,
    output,
    size_bytes: s.size,
    notes:
      "The simplified spec is on disk. Hand `output` to `serve_locally` " +
      "to try it, or to `info` to inspect.",
  };
}

export async function pack(args) {
  const dir = args.dir;
  if (typeof dir !== "string" || dir.length === 0) {
    throw new Error("`dir` must be a non-empty string (directory to pack)");
  }
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }

  const cliArgs = ["pack"];
  if (typeof args.output === "string" && args.output) {
    cliArgs.push("--output", args.output);
  }
  if (typeof args.name === "string" && args.name) {
    cliArgs.push("--name", args.name);
  }
  if (typeof args.description === "string" && args.description) {
    cliArgs.push("--description", args.description);
  }
  if (typeof args.min_version === "string" && args.min_version) {
    cliArgs.push("--min-version", args.min_version);
  }
  if (args.skip_git === true) {
    cliArgs.push("--skip-git");
  }
  cliArgs.push(dir);

  const [cmd, ...prefix] =
    resolved.type === "binary" ? [resolved.path] : resolved.invocation;
  const cmdline = [cmd, ...prefix, ...cliArgs].map(shellEscape).join(" ");
  let stdout;
  try {
    ({ stdout } = await exec(cmdline));
  } catch (err) {
    throw new Error(briefError((err.stderr && err.stderr.trim()) || err.message));
  }

  // The CLI prints `Packed <src> -> <out>` on success. Pull the output
  // path back out so the agent has a concrete file to hand on.
  const match = stdout.match(/Packed\s+.+?\s+->\s+(.+)$/m);
  const output = (match && match[1].trim()) || args.output || null;
  let sizeBytes = null;
  if (output) {
    const s = await stat(output).catch(() => null);
    if (s) sizeBytes = s.size;
  }
  return {
    dir,
    output,
    size_bytes: sizeBytes,
    notes:
      "The .mockz archive is on disk. Hand `output` to `serve_locally` " +
      "or `info` to inspect, or share the file/URL with someone else.",
  };
}

function baseName(input) {
  // Strip query/fragment if it's a URL; then the file basename without
  // extension.
  const noQuery = input.split(/[?#]/)[0];
  const base = path.basename(noQuery).replace(/\.[^.]+$/, "");
  return base || "spec";
}

function extFor(input) {
  const noQuery = input.split(/[?#]/)[0];
  const ext = path.extname(noQuery).toLowerCase();
  if (ext === ".json") return ".json";
  if (ext === ".yml" || ext === ".yaml") return ext;
  return ".yaml";
}

export function killAllLocal() {
  let killed = 0;
  for (const [pid, entry] of localServers.entries()) {
    try {
      entry.child.kill("SIGTERM");
      killed++;
    } catch {
      /* best-effort */
    }
    localServers.delete(pid);
  }
  return killed;
}

// Spawn the managed server with our sticky-port policy. Preferred
// order: (a) the port we got last time in this bridge session, (b)
// MANAGED_DEFAULT_PORT (2200 unless overridden), (c) kernel-pick.
//
// For (a) we skip the pre-bind probe — Node's net.createServer doesn't
// set SO_REUSEADDR, so it would falsely report a TIME_WAIT'd port as
// busy. mockzilla's Go listener uses SO_REUSEADDR and can claim the
// port just fine. Just try to spawn; if mockzilla fails, fall through.
//
// For (b) we DO probe — that catches the case where another process
// (orphan from a prior session, separate dev server, etc.) is actively
// LISTEN'd on the default port.
async function spawnManagedServer() {
  if (lastManagedPort) {
    try {
      const stamp = await spawnPortable({
        inputs: [MOCKS_ROOT],
        port: lastManagedPort,
        kind: "managed",
      });
      lastManagedPort = stamp.port;
      return stamp;
    } catch {
      // Last-port reuse failed (very unlikely with SO_REUSEADDR, but
      // possible if something else grabbed it). Fall through.
    }
  }

  if (
    Number.isInteger(MANAGED_DEFAULT_PORT) &&
    MANAGED_DEFAULT_PORT > 0 &&
    (await isPortFree(MANAGED_DEFAULT_PORT))
  ) {
    try {
      const stamp = await spawnPortable({
        inputs: [MOCKS_ROOT],
        port: MANAGED_DEFAULT_PORT,
        kind: "managed",
      });
      lastManagedPort = stamp.port;
      return stamp;
    } catch {
      // Default port was free at probe time but bind failed — race.
    }
  }

  const stamp = await spawnPortable({
    inputs: [MOCKS_ROOT],
    port: 0,
    kind: "managed",
  });
  lastManagedPort = stamp.port;
  return stamp;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.once("listening", () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, "0.0.0.0");
  });
}

async function spawnPortable({ inputs, port, kind, extraArgs = [] }) {
  if (starting) {
    throw new Error(
      "Another spawn is in flight. Wait for it to finish, then retry.",
    );
  }
  starting = true;
  try {
    const resolved = await resolveMockzilla();
    if (!resolved) {
      throw new Error(
        "mockzilla is not installed. Call install_cli first " +
          "(ask the user to choose a method).",
      );
    }

    const cliArgs = ["--ready-stamp", "--port", String(port), ...extraArgs, ...inputs];
    const [cmd, ...prefix] =
      resolved.type === "binary" ? [resolved.path] : resolved.invocation;
    const child = spawn(cmd, [...prefix, ...cliArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      env: allowPrivateUpstreams
        ? { ...process.env, APP_UPSTREAM_ALLOW_PRIVATE: "true" }
        : process.env,
    });

    const recentLines = [];
    const ready = waitForReadyStamp(child, recentLines);
    ready.finally(() => {
      child.stdout?.removeAllListeners("data");
      child.stdout?.resume();
    });

    // "close", not "exit": it fires after stdio drains, so the CLI's own
    // error line is already in recentLines.
    const exited = new Promise((_, reject) => {
      child.once("close", (code, signal) => {
        const reason = exitReason(recentLines);
        reject(
          new Error(
            `mockzilla exited before becoming ready (code=${code} signal=${signal})` +
              (reason ? `: ${reason}` : ""),
          ),
        );
      });
      child.once("error", reject);
    });

    let stamp;
    try {
      stamp = await Promise.race([ready, exited, timeout(READY_TIMEOUT_MS)]);
    } catch (err) {
      if (!child.killed) child.kill("SIGTERM");
      throw err;
    }

    localServers.set(child.pid, {
      child,
      input: inputs,
      port: stamp.port,
      url: stamp.url,
      services: stamp.services,
      kind,
    });

    child.once("exit", () => localServers.delete(child.pid));

    return {
      pid: child.pid,
      port: stamp.port,
      url: stamp.url,
      services: stamp.services,
      via: resolved.source,
    };
  } finally {
    starting = false;
  }
}

// Refuse to start a new server when another one of the wrong kind is
// already running. `wantKind` is what the caller wants to start; if a
// running server matches we let the caller take care of restart logic
// itself (mock_endpoint kills+restarts; serve_locally errors).
function refuseIfBusy(wantKind) {
  if (localServers.size === 0) return;
  const [, entry] = localServers.entries().next().value;
  if (entry.kind === wantKind) {
    if (wantKind === "adhoc") {
      throw new Error(
        `A mockzilla server is already running at ${entry.url} ` +
          `(input=${JSON.stringify(entry.input)}). Mockzilla combines ` +
          `multiple APIs into one server — call stop_locally then start ` +
          `again with all the inputs you want, OR reuse this URL.`,
      );
    }
    return; // managed-on-managed: caller handles restart
  }
  if (entry.kind === "adhoc" && wantKind === "managed") {
    throw new Error(
      `An ad-hoc mockzilla server is currently running at ${entry.url} ` +
        `(serving ${JSON.stringify(entry.input)}). Call stop_locally first, ` +
        `then mock_endpoint will start a managed server pointing at the ` +
        `mocks dir.`,
    );
  }
  if (entry.kind === "managed" && wantKind === "adhoc") {
    throw new Error(
      `A managed mock_endpoint server is running at ${entry.url}. ` +
        `Call stop_locally first to free it before starting an ad-hoc ` +
        `server with serve_locally.`,
    );
  }
}

async function killManaged() {
  if (localServers.size === 0) return false;
  const [pid, entry] = localServers.entries().next().value;
  if (entry.kind !== "managed") return false;
  entry.child.kill("SIGTERM");
  await new Promise((resolve) => entry.child.once("exit", resolve));
  localServers.delete(pid);
  return true;
}

function adminUrls(port) {
  const base = `http://localhost:${port}`;
  return {
    services: `${base}/.services`, // {items:[{name, resourceNumber}]}
    home: `${base}/`,
    healthz: `${base}/healthz`,
    notes:
      "Hit these via call_endpoint to introspect the running server. " +
      "/.services lists registered services with endpoint counts.",
  };
}

function isLocalhost(url) {
  try {
    const u = new URL(url);
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function normaliseInputs(input) {
  if (Array.isArray(input)) {
    return input.filter((s) => typeof s === "string" && s.length > 0);
  }
  if (typeof input === "string" && input.length > 0) {
    return [input];
  }
  return [];
}

function extensionFor(contentType) {
  const ct = contentType.toLowerCase();
  if (ct.includes("json")) return "json";
  if (ct.includes("html")) return "html";
  if (ct.includes("xml")) return "xml";
  if (ct.includes("yaml") || ct.includes("yml")) return "yaml";
  return "txt";
}

function waitForReadyStamp(child, recentLines) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        // mockzilla also writes coloured slog lines to stdout; skip
        // anything that doesn't look like our JSON stamp.
        if (!line.startsWith("{")) {
          rememberLine(recentLines, line);
          continue;
        }
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.status === "ready") {
            child.stdout.off("data", onData);
            resolve(parsed);
            return;
          }
        } catch {
          /* not the stamp; keep reading */
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr?.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        rememberLine(recentLines, line);
      }
    });
    child.once("error", reject);
  });
}

const RECENT_LINES_MAX = 20;

function rememberLine(recentLines, line) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!clean) return;
  recentLines.push(clean);
  if (recentLines.length > RECENT_LINES_MAX) recentLines.shift();
}

function exitReason(recentLines) {
  const errors = recentLines.filter((l) => /\bERR(OR)?\b/.test(l));
  return (errors.length > 0 ? errors : recentLines).slice(-3).join(" | ");
}

const GO_DURATION = /^(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/;
const ERROR_RULE_KEY = /^p([1-9]\d?|100)$/;

// The CLI applies these to a single service only. Checking here gives the
// agent a clear message instead of a failed spawn.
function serviceFlagArgs(args, inputs) {
  const out = [];
  if (args.latency !== undefined) {
    if (typeof args.latency !== "string" || !GO_DURATION.test(args.latency)) {
      throw new Error("`latency` must be a duration like \"100ms\" or \"1.5s\"");
    }
    out.push(`--latency=${args.latency}`);
  }
  if (args.errors !== undefined) {
    const rules = args.errors;
    if (rules === null || typeof rules !== "object" || Array.isArray(rules)) {
      throw new Error("`errors` must be an object like {\"p5\": 500, \"p10\": 503}");
    }
    const pairs = [];
    for (const [key, status] of Object.entries(rules)) {
      if (!ERROR_RULE_KEY.test(key)) {
        throw new Error(`\`errors\` key ${JSON.stringify(key)} must be p1 to p100`);
      }
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error(`\`errors.${key}\` must be an HTTP status from 100 to 599`);
      }
      pairs.push(`${key}=${status}`);
    }
    if (pairs.length > 0) out.push(`--errors=${pairs.join(",")}`);
  }
  if (args.mount !== undefined) {
    if (typeof args.mount !== "string" || args.mount.length === 0) {
      throw new Error("`mount` must be a non-empty string");
    }
    out.push(`--mount=${args.mount}`);
  }
  if (args.context !== undefined) {
    if (typeof args.context !== "string" || args.context.length === 0) {
      throw new Error("`context` must be a path to a context YAML file");
    }
    out.push(`--context=${args.context}`);
  }
  if (out.length > 0 && inputs.length !== 1) {
    throw new Error(
      "`latency`, `errors`, `mount` and `context` apply to one service, " +
        `so \`input\` must be a single spec or folder (got ${inputs.length}).`,
    );
  }
  return out;
}

const EXAMPLE_ENDPOINTS_MAX = 8;

// Turn the served spec's paths into URLs that actually answer. Only
// for one spec mounted as one service: with several, which input
// produced which mount is guesswork, and a wrong URL is worse than none.
async function exampleEndpoints(inputs, stamp) {
  if (inputs.length !== 1 || stamp.services.length !== 1) {
    return {
      endpoints_hint:
        "Several services are mounted. Call call_endpoint on " +
        `${stamp.url.replace(/\/$/, "")}/.services for the mounts, and ` +
        "`info` on an input for its paths. A URL is <mount>/<spec path>.",
    };
  }
  const svc = stamp.services[0];
  const prefix = `${stamp.url.replace(/\/$/, "")}${svc.path}`;
  const spec = await runInfo(inputs[0]).catch(() => null);
  const paths = Array.isArray(spec?.paths) ? spec.paths : [];
  if (paths.length === 0) return { endpoints_hint: null };
  return {
    endpoint_count: paths.length,
    example_endpoints: paths.slice(0, EXAMPLE_ENDPOINTS_MAX).map((p) => ({
      method: p.method,
      url: `${prefix}${p.path}`,
    })),
    endpoints_hint:
      `Every URL is ${prefix} + the spec's path` +
      (paths.length > EXAMPLE_ENDPOINTS_MAX
        ? `. ${paths.length - EXAMPLE_ENDPOINTS_MAX} more: call \`info\` on the input for all of them.`
        : ".") +
      " Substitute a real value for any {placeholder}.",
  };
}

// Returns the meta.json contents, or null when the defaults (200, no
// extra headers) already describe the response and no file is needed.
function buildMeta(args) {
  const meta = {};
  if (args.status !== undefined) {
    if (!Number.isInteger(args.status) || args.status < 200 || args.status > 599) {
      throw new Error("`status` must be an integer from 200 to 599");
    }
    if (args.status !== 200) meta.status = args.status;
  }
  if (args.headers !== undefined) {
    const h = args.headers;
    if (h === null || typeof h !== "object" || Array.isArray(h)) {
      throw new Error("`headers` must be an object of header name to string");
    }
    const entries = Object.entries(h);
    for (const [name, value] of entries) {
      if (typeof value !== "string") {
        throw new Error(`\`headers.${name}\` must be a string`);
      }
    }
    if (entries.length > 0) meta.headers = Object.fromEntries(entries);
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

async function assertMetaSupported() {
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }
  if (versionAtLeast(resolved.version, META_MIN_VERSION)) return;
  throw new Error(
    `mockzilla ${resolved.version} (${resolved.source}) cannot set a status ` +
      `or headers on a static response: meta.json arrived in ${META_MIN_VERSION}. ` +
      `Upgrade the installed CLI to ${MOCKZILLA_VERSION} or newer, or call ` +
      "install_cli to use the bridge's own copy. Retry without `status` and " +
      "`headers` to mock a 200.",
  );
}

async function assertErrorsSupported() {
  const resolved = await resolveMockzilla();
  if (!resolved) {
    throw new Error("mockzilla is not installed. Call install_cli first.");
  }
  if (versionAtLeast(resolved.version, ERRORS_MIN_VERSION)) return;
  throw new Error(
    `mockzilla ${resolved.version} (${resolved.source}) accepts \`errors\` ` +
      "but injects nothing: the flag had no effect before " +
      `${ERRORS_MIN_VERSION}. Upgrade the installed CLI to ` +
      `${MOCKZILLA_VERSION} or newer, or call install_cli to use the ` +
      "bridge's own copy. Retry without `errors` to serve normally.",
  );
}

function timeout(ms) {
  return new Promise((_, reject) =>
    setTimeout(
      () =>
        reject(
          new Error(`Timed out after ${ms}ms waiting for mockzilla to become ready`),
        ),
      ms,
    ),
  );
}
