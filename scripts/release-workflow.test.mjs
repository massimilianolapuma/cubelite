// Checks on the workflows that a run of CI would not notice: which job holds
// the updater signing key, and what may reach a release.
// Usage: node --test scripts/release-workflow.test.mjs
//
// Reads the YAML as text (no parser among the root's dependencies): jobs are
// the keys indented by two spaces under `jobs:`, steps the `- ` items at six.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function withoutComments(text) {
  return text.replace(/^\s*#.*\n/gm, "");
}

// { name: text } for every job of a workflow.
function jobsOf(workflow) {
  const [, body] = withoutComments(workflow).split(/^jobs:\n/m);
  const parts = body.split(/^ {2}([\w-]+):\n/m).slice(1);
  return Object.fromEntries(
    Array.from({ length: parts.length / 2 }, (_, i) => [parts[2 * i], parts[2 * i + 1]]),
  );
}

const stepsOf = (job) => job.split(/^ {6}- /m).slice(1);

const release = read(".github/workflows/release.yml");
const jobs = jobsOf(release);

test("the signing key is in the environment of one step, in sign-updater", () => {
  assert.equal(withoutComments(release).match(/secrets\./g).length, 1);
  const holders = stepsOf(jobs["sign-updater"]).filter((step) => step.includes("secrets."));
  assert.equal(holders.length, 1);
  assert.match(holders[0], /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.match(holders[0], /run: scripts\/sign-updater\.sh assets$/m);
});

test("the build does not sign, and hands over no signature", () => {
  assert.match(jobs["build-desktop"], /tauri:build --no-sign$/m);
  assert.doesNotMatch(jobs["build-desktop"], /\.sig\b/);
});

test("the signing job runs no dependency's install script and has a read-only token", () => {
  const job = jobs["sign-updater"];
  assert.match(job, /pnpm install --frozen-lockfile --ignore-scripts$/m);
  assert.match(job, /permissions:\n {6}contents: read\n {4}\S/);
});

test("nothing is published unless signing succeeded", () => {
  assert.match(jobs["publish-release"], /needs: \[version, sign-updater\]/);
  assert.match(jobs["publish-release"], /if: .*needs\.sign-updater\.result == 'success'/);
});

test("no expression is interpolated into a release script", () => {
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of stepsOf(job)) {
      const script = step.split(/^\s*run: /m)[1] ?? (step.startsWith("run: ") ? step : "");
      assert.doesNotMatch(script, /\$\{\{/, `${name}: ${step.split("\n")[0]}`);
    }
  }
});
