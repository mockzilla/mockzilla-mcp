// The install download against fake releases, and every tool that runs another
// program, with fake programs that log their arguments. Needs no network.
// Run via `node scripts/install-smoke.mjs`.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const home = await mkdtemp(path.join(tmpdir(), "mockzilla-mcp-install-"));
const bin = path.join(home, "bin");
const log = path.join(home, "calls.log");
const systemPath = process.env.PATH;
await mkdir(bin);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PATH = bin;
delete process.env.MOCKZILLA_BIN_VERSION;

const pinned = await import("../lib/install.js");
const { installCli, MOCKZILLA_VERSION, PINNED_SHA256 } = pinned;
process.env.MOCKZILLA_BIN_VERSION = "1.2.3";
const other = await import("../lib/install.js?other");
delete process.env.MOCKZILLA_BIN_VERSION;

const cache = path.join(home, ".cache", "mockzilla-mcp", "bin");
const goos = { darwin: "darwin", linux: "linux", win32: "windows" }[process.platform];
const goarch = { x64: "amd64", arm64: "arm64" }[process.arch];
const target = `${goos}-${goarch}${goos === "windows" ? ".exe" : ""}`;
const program = "#!/bin/sh\necho v1.2.3\n";
const sha256 = createHash("sha256").update(program).digest("hex");

await downloadCheck();
if (process.platform !== "win32") await programCalls();
console.log("install-smoke: ok");

async function downloadCheck() {
  const name = `mockzilla-v1.2.3-${target}`;
  const digest = `sha256:${sha256}`;
  await refuses(pinned, "a file that is not the pinned one", program);
  await refuses(other, "another file", `${program}echo changed\n`, [{ name, digest }]);
  await refuses(other, "a cut-off file", program.slice(0, -5), [{ name, digest }]);
  await refuses(other, "a file with no sha256 listed", program, [{ name, digest: null }]);
  await refuses(other, "a file the release does not list", program, [{ name: "other", digest }]);
  if (process.platform === "win32") return;

  await installs(other, "the listed file", [{ name, digest }]);
  const shipped = PINNED_SHA256[target];
  PINNED_SHA256[target] = sha256;
  await installs(pinned, "the pinned file, without asking GitHub for its sum");
  PINNED_SHA256[target] = shipped;
}

async function refuses(bridge, what, served, assets) {
  fakeRelease(bridge.MOCKZILLA_VERSION, served, assets);
  const err = await bridge.installCli({ method: "download" }).then(() => null, (e) => e);
  check(/was not installed/.test(err?.message ?? ""), `install refuses ${what} (got ${err?.message})`);
  check((await readdir(cache)).length === 0, `${what} leaves nothing in the cache`);
}

async function installs(bridge, what, assets) {
  fakeRelease(bridge.MOCKZILLA_VERSION, program, assets);
  const done = await bridge.installCli({ method: "download" });
  check(done.version === "1.2.3", `install takes ${what} (got ${done.version})`);
}

// Node picks its shell by process.platform, so claiming Windows makes a call
// through a shell start COMSPEC, which here only logs that it ran.
async function programCalls() {
  const help = ["info", "lint", "generate"].map((c) => `  mockzilla ${c} <spec>`).join("\\n");
  await fakeProgram("mockzilla", `case "$1" in
  --version) echo v${MOCKZILLA_VERSION} ;;
  --help) printf '${help}\\n' ;;
  simplify) echo '{}' > "$3" ;;
  *) echo '{}' ;;
esac`);
  await fakeProgram("go", `[ "$1" = install ] && cp "${bin}/mockzilla" "${bin}/mockzilla.exe"
[ "$2" = GOBIN ] && echo "${bin}"
exit 0`);
  await fakeProgram("gh", `case "$1 $2" in
  "--version ") ;;
  "auth status") echo "Token scopes: 'workflow'" ;;
  "repo list") echo '[{"nameWithOwner":"acme/mocks"}]' ;;
  *) exit 1 ;;
esac`);
  await fakeProgram("comspec", "");
  process.env.comspec = path.join(bin, "comspec");
  Object.defineProperty(process, "platform", { value: "win32" });

  const spec = path.join(home, `a "b" & %PATH% $(c) 'd'.yml`);
  const out = path.join(home, "out.yml");
  await writeFile(spec, "openapi: 3.0.0\n");
  const local = await import("../lib/local.js");
  const { discoverSpecs } = await import("../lib/discover.js");
  const github = await import("../lib/github.js");

  for (const [what, call, want] of [
    ["info", () => local.info({ input: spec }), `mockzilla|info|${spec}|`],
    ["lint", () => local.lint({ input: spec }), `mockzilla|lint|--format|json|${spec}|`],
    ["generate", () => local.generate({ dir: home, spec }), `mockzilla|generate|-v|${spec}|`],
    ["simplify", () => local.simplify({ input: spec, output: out }), `mockzilla|simplify|--output|${out}|${spec}|`],
    ["pack", () => local.pack({ dir: spec }), `mockzilla|pack|${spec}|`],
    ["discover_specs", () => discoverSpecs({ dir: home }), `mockzilla|info|${spec}|`],
    ["install_cli", () => installCli({ method: "go-install" }), "go|install|"],
    ["list_github_repos", () => github.listGithubRepos({ owner: `a" & b` }), `gh|repo|list|a" & b|`],
    [
      "publish_to_github",
      () => github.publishToGithub({ repo: "acme/new", visibility: "private", source: home, description: `a" & b` }).catch(() => {}),
      `gh|repo|create|acme/new|--private|--description|a" & b|`,
    ],
  ]) {
    await writeFile(log, "");
    await call();
    const calls = await readFile(log, "utf8");
    check(!calls.includes("comspec|"), `${what} starts no shell`);
    check(calls.includes(want), `${what} passes its arguments whole (got ${calls})`);
  }
}

function fakeRelease(version, body, assets) {
  globalThis.fetch = async (url) => {
    if (assets && url === `https://api.github.com/repos/mockzilla/mockzilla/releases/tags/v${version}`) {
      return new Response(JSON.stringify({ assets }));
    }
    if (url === `https://github.com/mockzilla/mockzilla/releases/download/v${version}/mockzilla-v${version}-${target}`) {
      return new Response(body);
    }
    throw new Error(`unexpected request: ${url}`);
  };
}

async function fakeProgram(name, body) {
  await writeFile(
    path.join(bin, name),
    `#!/bin/sh
PATH='${systemPath}'
{ printf '%s|' ${name} "$@"; echo; } >> '${log}'
${body}
`,
    { mode: 0o755 },
  );
}

function check(ok, what) {
  if (!ok) {
    console.error(`install-smoke: FAILED: ${what}`);
    process.exit(1);
  }
}
