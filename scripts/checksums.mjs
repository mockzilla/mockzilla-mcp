// Compares PINNED_SHA256 in lib/install.js with what GitHub lists for the release of PINNED_VERSION.
// A GITHUB_TOKEN, when set, lifts GitHub's limit for anonymous requests.
// Run via `node scripts/checksums.mjs`.

import { PINNED_SHA256, PINNED_VERSION } from "../lib/install.js";

const url = `https://api.github.com/repos/mockzilla/mockzilla/releases/tags/v${PINNED_VERSION}`;
const token = process.env.GITHUB_TOKEN;
const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
if (!res.ok) throw new Error(`GET ${url} returned ${res.status}`);

const prefix = `mockzilla-v${PINNED_VERSION}-`;
const listed = Object.fromEntries(
  (await res.json()).assets
    .filter((a) => a.name.startsWith(prefix))
    .map((a) => [a.name.slice(prefix.length), String(a.digest).replace(/^sha256:/, "")]),
);
const lines = (sums) => Object.entries(sums).map(([target, sum]) => `  "${target}": "${sum}",`).sort().join("\n");
if (lines(listed) !== lines(PINNED_SHA256)) {
  console.error(`checksums: PINNED_SHA256 differs from release v${PINNED_VERSION}, which lists:\n${lines(listed)}`);
  process.exit(1);
}
console.log(`checksums: ok (v${PINNED_VERSION})`);
