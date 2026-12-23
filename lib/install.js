// Install + resolve. Owns the bridge's mockzilla cache and the
// `check_cli` / `install_cli` tools the agent calls.
//
// Cache layout under ~/.cache/mockzilla-mcp/:
//   bin/mockzilla(.exe)  — downloaded or go-installed binary
//   config.json          — {method, version, invocation?} record of how
//                          the cache was populated, so resolveMockzilla
//                          can pick the right invocation later

import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile, readFile, chmod, copyFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const PINNED_VERSION = "2.14.0";
// The release files of PINNED_VERSION. `make checksums` compares them with the release.
export const PINNED_SHA256 = {
  "darwin-amd64": "e6b9cb821d2b9500c7941a650c546c50252847e09eeda2a60d2564b5c4638b98",
  "darwin-arm64": "e7f72b9c841a330d8a1ca712bf8883382de1a3ba2d3f36eeaa7dacdf446ed1b4",
  "linux-amd64": "ee172f666045059c3bcce007f27cf8b558d61ab17816b7785a0e0a679a657f73",
  "linux-arm64": "02c28e26d27f7caf83df0ed418df5364ccee31e018f2b54ed40ff9ce1beaf7c3",
  "windows-amd64.exe": "628a3fd672cadb0fa9133abb7bf5c2b4f174961f1d598fb08c6c779259392a59",
  "windows-arm64.exe": "f379825821dde38c721d9c39d7d0169112c6af6077cd91ede75115b59a34e3b2",
};
export const MOCKZILLA_VERSION =
  process.env.MOCKZILLA_BIN_VERSION || PINNED_VERSION;
export const MOCKZILLA_MODULE = "github.com/mockzilla/mockzilla/v2/cmd/mockzilla";

const CACHE_DIR = path.join(homedir(), ".cache", "mockzilla-mcp");
const CACHE_BIN_DIR = path.join(CACHE_DIR, "bin");
const CACHE_BIN_NAME =
  process.platform === "win32" ? "mockzilla.exe" : "mockzilla";
const CACHE_BIN_PATH = path.join(CACHE_BIN_DIR, CACHE_BIN_NAME);
const CACHE_CONFIG_PATH = path.join(CACHE_DIR, "config.json");

export async function checkCli() {
  const resolved = await resolveMockzilla();
  if (resolved) {
    return {
      installed: true,
      source: resolved.source,
      version: resolved.version,
      ...(resolved.type === "binary"
        ? { path: resolved.path }
        : { invocation: resolved.invocation }),
    };
  }

  const goAvailable = await hasGo();
  return {
    installed: false,
    install_options: buildInstallOptions(goAvailable),
    notes:
      "No mockzilla CLI on PATH or in the bridge cache. Suggest " +
      "`install_cli`; ask the user whether they want to download the " +
      "prebuilt binary, build from source via `go install`, or skip " +
      "install entirely and use `go run`.",
  };
}

export async function installCli(args) {
  const method = args.method || "download";
  await mkdir(CACHE_BIN_DIR, { recursive: true });

  if (method === "download") return await installViaDownload();
  if (method === "go-install") return await installViaGoInstall();
  if (method === "go-run") return await installViaGoRun();
  throw new Error(`Unknown install method: ${method}`);
}

// resolveMockzilla returns how to invoke mockzilla on this machine, or
// null if it isn't available. Resolution order: system PATH → bridge
// cache binary → cached `go-run` invocation. Each candidate is verified
// (with `--version` for binaries, with `go version` for go-run) so
// stale cache entries don't poison serve_locally.
export async function resolveMockzilla() {
  try {
    const { stdout } = await execFile("mockzilla", ["--version"]);
    return {
      type: "binary",
      path: "mockzilla",
      version: stdout.trim().replace(/^v/, ""),
      source: "system",
    };
  } catch {
    /* not on PATH */
  }

  const config = await readConfig();
  if (config && (config.method === "download" || config.method === "go-install")) {
    try {
      const { stdout } = await execFile(CACHE_BIN_PATH, ["--version"]);
      return {
        type: "binary",
        path: CACHE_BIN_PATH,
        version: stdout.trim().replace(/^v/, ""),
        source: "cache",
      };
    } catch {
      /* cache binary missing or broken */
    }
  }

  if (
    config &&
    config.method === "go-run" &&
    Array.isArray(config.invocation) &&
    (await hasGo())
  ) {
    return {
      type: "go-run",
      invocation: config.invocation,
      version: config.version,
      source: "go-run",
    };
  }

  return null;
}

function buildInstallOptions(goAvailable) {
  const options = [
    {
      method: "download",
      recommended: true,
      requires: ["network access to github.com"],
      summary:
        `Pull the prebuilt mockzilla v${MOCKZILLA_VERSION} binary for ` +
        `${process.platform}/${process.arch} into the bridge cache.`,
    },
  ];
  if (goAvailable) {
    options.push({
      method: "go-install",
      requires: ["go on PATH"],
      summary:
        `Compile mockzilla v${MOCKZILLA_VERSION} from source via ` +
        `\`go install\`. Audit-friendly; needs the Go toolchain.`,
    });
    options.push({
      method: "go-run",
      requires: ["go on PATH"],
      summary:
        `Skip install: future serve_locally calls will use ` +
        `\`go run ${MOCKZILLA_MODULE}@v${MOCKZILLA_VERSION}\`. ` +
        `First run compiles into Go's module cache; later runs are instant.`,
    });
  } else {
    for (const method of ["go-install", "go-run"]) {
      options.push({
        method,
        requires: ["go on PATH"],
        available: false,
        summary: "Go is not on PATH; install Go first if you want this method.",
      });
    }
  }
  return options;
}

async function installViaDownload() {
  const goos = nodePlatformToGoos(process.platform);
  const goarch = nodeArchToGoarch(process.arch);
  if (!goos || !goarch) {
    throw new Error(
      `No prebuilt binary for ${process.platform}/${process.arch}. ` +
        `Try method: "go-install" or "go-run".`,
    );
  }
  const ext = goos === "windows" ? ".exe" : "";
  const target = `${goos}-${goarch}${ext}`;
  const assetName = `mockzilla-v${MOCKZILLA_VERSION}-${target}`;
  const url = `https://github.com/mockzilla/mockzilla/releases/download/v${MOCKZILLA_VERSION}/${assetName}`;

  const want =
    MOCKZILLA_VERSION === PINNED_VERSION
      ? PINNED_SHA256[target]
      : await publishedSha256(assetName);
  const tmpPath = `${CACHE_BIN_PATH}.partial`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`download failed: ${res.status} ${res.statusText} ${url}`);
  }
  await pipeline(res.body, createWriteStream(tmpPath));
  const got = createHash("sha256").update(await readFile(tmpPath)).digest("hex");
  if (got !== want) {
    await rm(tmpPath, { force: true });
    throw new Error(
      `${assetName} was not installed: its sha256 is ${got}, and ${want} was expected.`,
    );
  }
  await chmod(tmpPath, 0o755);
  await rename(tmpPath, CACHE_BIN_PATH);

  await writeConfig({ method: "download", version: MOCKZILLA_VERSION });

  const { stdout } = await execFile(CACHE_BIN_PATH, ["--version"]);
  return {
    method: "download",
    version: stdout.trim().replace(/^v/, ""),
    path: CACHE_BIN_PATH,
    asset: assetName,
  };
}

// For a version MOCKZILLA_BIN_VERSION names. GitHub computes this when a release file is uploaded.
async function publishedSha256(assetName) {
  const url = `https://api.github.com/repos/mockzilla/mockzilla/releases/tags/v${MOCKZILLA_VERSION}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`checksum lookup failed: ${res.status} ${res.statusText} ${url}`);
  }
  const { assets = [] } = await res.json();
  const digest = assets.find((a) => a.name === assetName)?.digest;
  if (!digest?.startsWith("sha256:")) {
    throw new Error(`${assetName} was not installed: the release lists no sha256 for it.`);
  }
  return digest.slice("sha256:".length);
}

async function installViaGoInstall() {
  if (!(await hasGo())) {
    throw new Error(
      'Go is not on PATH. Install Go first or use method: "download".',
    );
  }
  const target = `${MOCKZILLA_MODULE}@v${MOCKZILLA_VERSION}`;
  const { stdout: gobinRaw } = await execFile("go", ["env", "GOBIN"]);
  let gobin = gobinRaw.trim();
  if (!gobin) {
    const { stdout: gopathRaw } = await execFile("go", ["env", "GOPATH"]);
    gobin = path.join(gopathRaw.trim(), "bin");
  }
  try {
    await execFile("go", ["install", target]);
  } catch (err) {
    throw withGoHint(err);
  }
  const compiledPath = path.join(gobin, CACHE_BIN_NAME);
  await copyFile(compiledPath, CACHE_BIN_PATH);
  await chmod(CACHE_BIN_PATH, 0o755);
  await writeConfig({ method: "go-install", version: MOCKZILLA_VERSION });

  const { stdout } = await execFile(CACHE_BIN_PATH, ["--version"]);
  return {
    method: "go-install",
    version: stdout.trim().replace(/^v/, ""),
    path: CACHE_BIN_PATH,
    source_module: target,
  };
}

async function installViaGoRun() {
  if (!(await hasGo())) {
    throw new Error(
      'Go is not on PATH. Install Go first or use method: "download".',
    );
  }
  const invocation = ["go", "run", `${MOCKZILLA_MODULE}@v${MOCKZILLA_VERSION}`];
  await writeConfig({
    method: "go-run",
    version: MOCKZILLA_VERSION,
    invocation,
  });
  return {
    method: "go-run",
    version: MOCKZILLA_VERSION,
    invocation,
    notes:
      "Nothing was downloaded. The first serve_locally call will compile " +
      "via Go's module cache (slow first time, instant after).",
  };
}

export const GO_HINT =
  'If Go is the problem, install_cli with method: "download" fetches a prebuilt binary and needs no Go.';

function withGoHint(err) {
  const text = (err.stderr || err.message || "").trim();
  return new Error(`${text}\n${GO_HINT}`);
}

async function readConfig() {
  try {
    const raw = await readFile(CACHE_CONFIG_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeConfig(cfg) {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(CACHE_CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

async function hasGo() {
  try {
    await execFile("go", ["version"]);
    return true;
  } catch {
    return false;
  }
}

function nodePlatformToGoos(p) {
  return { darwin: "darwin", linux: "linux", win32: "windows" }[p];
}

function nodeArchToGoarch(a) {
  return { x64: "amd64", arm64: "arm64" }[a];
}
