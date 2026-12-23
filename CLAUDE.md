# mockzilla-mcp

Stdio MCP server bridging Claude Desktop / Cursor / etc. to mockzilla.
Pure-JS, no build step, ESM, Node ≥ 18.

## Layout

```
bin/cli.js     JSON-RPC entry: stdin loop, dispatch, signal handlers.
lib/tools.js   The local tool registry (descriptions + handler refs).
lib/install.js check_cli, install_cli, resolveMockzilla, cache helpers.
lib/local.js   serve_locally, stop_locally, info, lint, simplify, pack,
               generate, child tracking.
lib/discover.js discover_specs (filesystem scan + spec summaries).
lib/history.js  request_history (list) and diagnose_requests (analysis),
               both read from the running server's /.history API.
lib/replay.js   setup_replay (writes a replay block into config.yml) and
               list_replays, reading /.replay.
lib/github.js  publish_to_github and friends: push mocks to the user's own
               repo so the Mockzilla action deploys them. Drives their `gh`.
lib/docs.js    mockzilla_docs_{topics,read,search}, served from the packaged
               docs/ (MOCKZILLA_DOCS_DIR points at another build).
docs/          Built by `make build`, not in git. Ships in the npm tarball.
lib/version.js Bridge version + npm registry update check (bridge_status).
lib/auth.js    Hosted-plane login: OAuth in the browser, saved tokens, refresh.
lib/proxy.js   Hosted-plane forwarding with the saved login or MOCKZILLA_TOKEN.
lib/hosted.js  Hosted tool definitions packed at build, listed before login.
lib/util.js    Tiny shared helpers.
```

`bin/cli.js` is the only file the npm bin entry runs. It owns the
JSON-RPC loop and delegates everything else.

## Publishing to GitHub

`lib/github.js` is the only part of the bridge that writes outside this
machine. It drives the user's own `gh`, pushes to a repository they
name, and the deployed URL is public whatever the repo's visibility.
So: `visibility` has no default, the repo is never invented, an
existing services folder is merged into rather than replaced, and an
existing workflow is never overwritten.

Three things that bite:

- **Pushing `.github/workflows/` needs the `workflow` scope.** Without
  it git rejects the push with an error that never says so, hence
  `assertScope`.
- **Portable and codegen repos want different shapes.** A codegen repo
  (`go.mod` plus `cmd/server`) deploys a built Go server and ignores
  service folders, so publishing portable mocks into one changes
  nothing. That is the only way to get real logic or state.
- **A free simulation runs in 128MB**, and a spec costs far more parsed
  than on disk, so large specs fail the deploy on memory. Both tools
  warn and point at `simplify`.

Teardown only works through a `workflow_dispatch` run with
`delete: true`; push and pull_request triggers cannot supply it. The
workflow this bridge writes has that trigger, and both official
templates gained it too. A repository wired up before that, or with a
workflow of its own, still may not have it, so the tools report
`teardown_ready` from the workflow actually in the repo rather than
assuming.

## Two planes

- **Local plane.** Tools that touch the user's machine. Defined in
  `lib/tools.js`, handlers live in `lib/install.js` or `lib/local.js`.
  Always available — no auth, no token.
- **Hosted plane.** Tools the hosted Mockzilla server defines. Proxied through once the user logs in with the
  `login` tool (or `MOCKZILLA_TOKEN` is set). The bridge is its own OAuth
  client: it identifies itself with the metadata document at
  `https://mockzilla.org/mcp-client.json` and catches the callback on
  `127.0.0.1`. Logins are saved per server URL, and every bridge process
  on the machine shares them, so refreshes take a file lock (refresh
  tokens rotate, and reusing one revokes the connection).
  When the bridge sees a `tools/call` for a name it doesn't recognise
  locally, it forwards to the hosted endpoint.
  Hosted tools are listed before login too, from `hosted-tools.json` packed
  at build: not every client re-reads the tool list when a login lands
  (Claude Desktop didn't). Calling one before login returns a tool error
  asking the agent to log in and call it again. After login the live list
  from the hosted server replaces the packed one.

Tool names must not collide — local tools always win the dispatch, so a
local tool with the same name as a hosted one would shadow it.

## Adding a new local tool

There's a registry pattern — `lib/tools.js` is the single source of
truth for what the agent sees. The actual handler lives in
`lib/local.js` (or, if it's an install/cache concern, `lib/install.js`).

### 1. Write the handler

Add an `async` function to `lib/local.js`:

```js
export async function describe_thing(args) {
  // Validate args. Throw if invalid; the bridge translates thrown
  // errors into MCP `isError: true` results so the agent surfaces
  // them to the user.
  if (typeof args.target !== "string") {
    throw new Error("`target` must be a string");
  }

  // Do the work. Plain return value becomes the result's JSON text
  // content. Keep it small and structured — the agent reads it.
  return { target: args.target, observed: someState() };
}
```

Conventions for handlers:

- **Throw on bad input.** Don't return `{error: ...}` — throw. The
  dispatcher in `bin/cli.js` already converts thrown errors into MCP
  tool errors with `isError: true`.
- **Validate inputs.** JSON Schema in the registry is advisory only —
  not all clients enforce it. Re-validate types and ranges in the
  handler.
- **No `any` returns.** Return shapes the agent can render. Prefer
  small, named fields over big nested blobs.
- **Long-running ops:** the bridge has a 30s implicit budget per
  tools/call (see `READY_TIMEOUT_MS` in `lib/local.js`). If you need
  longer, surface progress as a follow-up tool — see how
  `serve_locally` + `stop_locally` separate concerns.
- **Side effects:** if the tool writes files, spawns processes, or
  makes network calls, *say so explicitly in the description*. The
  description is the only consent surface the agent has.

### 2. Register it

Add an entry to `LOCAL_TOOLS` in `lib/tools.js`:

```js
import { describe_thing } from "./local.js";

export const LOCAL_TOOLS = {
  // ...existing tools...

  describe_thing: {
    description:
      "One sentence on WHAT it does. One sentence on WHEN to use it " +
      "(especially: prefer it over which other tool, if any). One " +
      "sentence on side effects if any.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
      },
      required: ["target"],
      additionalProperties: false,
    },
    handler: describe_thing,
  },
};
```

The description is what the agent reads to decide whether to call your
tool. Spend time on it. Tell the agent what it's for, when to prefer it
over another tool, what shape of input is valid.

### 3. Smoke-test

There's no test framework: the tests are stdio round-trips under
`scripts/`, all run by `make smoke`. Add coverage to
`scripts/behavior-smoke.mjs`, which asserts that what a tool *reports*
matches what the server actually *does*. Every check in it stands for a
bug where the two disagreed, so a new tool belongs there if it reports
anything it does not directly control.

A quick one-off round-trip, without the harness:

```bash
(cat <<EOF
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"describe_thing","arguments":{"target":"foo"}}}
EOF
sleep 2) | node bin/cli.js
```

Then restart Claude Desktop and ask the agent something that should
trigger the tool. The agent's choice (or non-choice) is the real test.

When a tool depends on a CLI feature, gate it on the version. An older
CLI that accepts a flag and ignores it is worse than one that refuses:
`serve_locally`'s `errors` silently injected nothing before 2.8.17, and
`mock_endpoint`'s `meta.json` needs 2.8.20. A new subcommand is worse
still: an older CLI reads `lint` or `generate` as a path to serve, so
`cliHasCommand` checks the usage text first. See `assertErrorsSupported`,
`assertMetaSupported` and `cliHasCommand` in `lib/local.js`. Validate a
`meta.json` before writing it: one the engine rejects takes its whole
service down, so a bad call would break every other mock too.

Two traps worth knowing before touching history or replay:

- **History only ever holds two kinds of response.** A replayed or
  cached response short-circuits before the history middleware, so
  neither is recorded at all: every entry is either from an upstream or
  generated. Read `isFromUpstream`, which is right on every version.
  The stored `X-Mockzilla-Source` was the upstream's own tag rather
  than ours before engine 2.8.21, so it could read `cache` on a
  response served as `upstream`. Tell the user what is missing: a call
  absent from history was probably replayed or cached, not skipped.
- **`curl -H 'X-Mockzilla-Replay:'` sends nothing.** curl reads a
  valueless `-H` as "remove this header", so that spelling silently
  disables replay. The empty form is `-H 'X-Mockzilla-Replay;'`.
  `call_endpoint` has no such quirk.

## Style

- ESM, no CommonJS.
- No transpilation. Code is shipped as-is.
- No `any`. Validate at the boundary, then trust types.
- No emojis in code or output unless the user asks.
- One short comment line above non-obvious code; explain the WHY, not
  the WHAT. Names should make the WHAT obvious.
- Don't add new dependencies casually. The current dep list is
  intentionally empty (Node builtins only).
- Public exports first, private helpers below — same as the
  mockzilla repo's CLAUDE.md.

## Testing the install flow

`install_cli` writes to `~/.cache/mockzilla-mcp/`. To re-test from a
clean slate: `rm -rf ~/.cache/mockzilla-mcp`. To test the cache
fallback (when system mockzilla isn't on PATH), temporarily move the
binary aside: `mv $(command -v mockzilla){,.bak}` then run; restore
after.

## Adding a hosted tool

Hosted tools are defined on the hosted server, not here. After login the
bridge reads them live through `tools/list`. Before login it lists the copy in
`hosted-tools.json`, which `make build` takes from the same published bundle as
the docs. So a new hosted tool reaches logged-out agents only once the bundle is
republished and the bridge is released.

## Docs

`docs/` ships in the npm package, so the docs tools answer from local files:
no network, no login, and no URL for the agent to fetch. It holds `index.json`
(categories, and each topic's id, title, summary and public URL) plus one
markdown file per topic. It is built, not committed: run `make build` before
running the bridge from a checkout.

Three sources, all built by `scripts/build.mjs`, which also writes `hosted-tools.json`:

- **Product docs.** Mockzilla publishes them, with the hosted tool
  definitions, as one bundle. `make build` fetches it with `DOCS_BUNDLE_CMD`,
  set in `local.mk`, which git ignores. CI builds from
  `scripts/fixtures/mcp.json` instead.
- **Engine docs.** The `docs/` folder of github.com/mockzilla/mockzilla at the
  tag `MOCKZILLA_VERSION` pins, so they describe the CLI the bridge installs.
  `MOCKZILLA_ENGINE_DIR=../mockzilla` reads a local checkout instead.
- **Codegen docs.** The README and `docs/` of
  github.com/mockzilla/mockzilla-codegen at the version the engine's
  `go.mod` requires, since that is what `mockzilla generate` runs. They
  go under `codegen/`, the README as `codegen/overview`.
  `MOCKZILLA_CODEGEN_DIR=../mockzilla-codegen` reads a local checkout.
  A relative link to a file that is not a topic becomes its GitHub URL.

The script turns a link to another topic into that topic's id and an image into
its alt text, so nothing in a topic tempts the agent to fetch a URL.

A docs change reaches agents with the next release: publish the docs, then
either cut a GitHub release or run `make publish-all`. Both build first. The
release workflow reads the bundle straight from S3 with the `github-mcp-release`
role, which can read that one key and nothing else. A release also starts the
MCP registry workflow, which polls npm for the version before it publishes
`server.json`. To preview an unpublished bundle, save it as
`.docs-platform.json` and run `make build-local`.

## Versioning

Two version axes, deliberately separate:

- **Bridge version** in `package.json`. This is what users get from
  `npx @mockzilla/mcp@latest`. Bump on every published change.
- **Mockzilla CLI pin** as `PINNED_VERSION` in `lib/install.js`.
  Bump when the bridge starts depending on a newer CLI flag or
  subcommand, and `PINNED_SHA256` with it: `make checksums` prints the
  sums of the release when they differ, and a release stops on it. Users can override at runtime with `MOCKZILLA_BIN_VERSION`.

The `bridge_status` tool (`lib/version.js`) reads the bridge version
from `package.json` and compares against `https://registry.npmjs.org/@mockzilla/mcp/latest`.
The agent calls it on demand; the result is cached for 5 minutes to
avoid hammering the registry. Background warming on startup makes the
first call instant.
