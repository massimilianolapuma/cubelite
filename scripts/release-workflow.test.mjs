// Checks on the workflows that a run of CI would not notice: which job holds
// the updater signing key, and what may reach a release.
// Usage: node --test scripts/release-workflow.test.mjs
//
// Reads the YAML as text (no parser among the root's dependencies): jobs are
// the keys indented by two spaces under `jobs:`, steps the `- ` items at six.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  // The bare word: `secrets["NAME"]` and `toJSON(secrets)` read them too.
  assert.equal(withoutComments(release).match(/\bsecrets\b/g).length, 1);
  const holders = stepsOf(jobs["sign-updater"]).filter((step) => /\bsecrets\b/.test(step));
  assert.equal(holders.length, 1);
  assert.match(holders[0], /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.match(holders[0], /run: scripts\/sign-updater\.sh assets$/m);
});

test("the build does not sign, and hands over no signature", () => {
  assert.match(jobs["build-desktop"], /tauri:build --no-sign$/m);
  assert.doesNotMatch(jobs["build-desktop"], /\.sig\b/);
});

test("the signing job runs two commands, no install script, and has a read-only token", () => {
  const job = jobs["sign-updater"];
  const commands = [...job.matchAll(/^ {6}(?:- | {2})run: (.*)$/gm)].map(([, command]) => command);
  assert.deepEqual(commands, [
    "pnpm install --frozen-lockfile --ignore-scripts",
    "scripts/sign-updater.sh assets",
  ]);
  assert.match(job, /permissions:\n {6}contents: read\n {4}\S/);
});

const conditionOf = (job) => job.match(/^ {4}if: (.*)$/m)[1];

test("signing accepts a failed platform", () => {
  assert.match(jobs["sign-updater"], /^ {4}needs: \[version, build-desktop\]$/m);
  assert.equal(
    conditionOf(jobs["sign-updater"]),
    "always() && needs.version.outputs.should_release == 'true' && " +
      "(needs.build-desktop.result == 'success' || needs.build-desktop.result == 'failure')",
  );
});

test("nothing is published unless signing succeeded", () => {
  assert.match(jobs["publish-release"], /^ {4}needs: \[version, sign-updater\]$/m);
  assert.equal(
    conditionOf(jobs["publish-release"]),
    "always() && needs.version.outputs.should_release == 'true' && needs.sign-updater.result == 'success'",
  );
});

test("the three signatures are handed over, and publishing takes every artifact", () => {
  const upload = stepsOf(jobs["sign-updater"]).find((step) => step.includes("actions/upload-artifact@"));
  assert.deepEqual(upload.match(/^ {12}\S.*$/gm).map((line) => line.trim()), [
    "assets/CubeLite-Desktop-macOS.app.tar.gz.sig",
    "assets/CubeLite-Desktop-Linux.AppImage.sig",
    "assets/CubeLite-Desktop-Windows-setup.exe.sig",
  ]);
  // A pattern or a name would leave out the bundles or the signatures.
  const download = stepsOf(jobs["publish-release"]).find((step) => step.includes("actions/download-artifact@"));
  assert.doesNotMatch(download, /^\s*(pattern|name|artifact-ids):/m);
});

test("no expression is interpolated into a release script", () => {
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of stepsOf(job)) {
      const script = step.split(/^\s*run: /m)[1] ?? (step.startsWith("run: ") ? step : "");
      assert.doesNotMatch(script, /\$\{\{/, `${name}: ${step.split("\n")[0]}`);
    }
  }
});

test("no cache of another run reaches a release", () => {
  const text = withoutComments(release);
  assert.doesNotMatch(text, /rust-cache|actions\/cache|^\s*cache: (?!"false"$)/m);
  const deps = stepsOf(jobs["build-desktop"]).find((step) => step.includes("tauri-linux-deps"));
  assert.match(deps, /cache: "false"$/m);
  for (const step of Object.values(jobs).flatMap(stepsOf)) {
    if (step.includes("actions/setup-node@")) assert.match(step, /package-manager-cache: false$/m);
  }
});

test("tauri-linux-deps restores and uses the .deb cache only when its cache input is true", () => {
  const action = withoutComments(read(".github/actions/tauri-linux-deps/action.yml"));
  const steps = action.split(/^ {4}- /m).slice(1);
  const restore = steps.find((step) => step.includes("actions/cache@"));
  assert.match(restore, /^ {6}if: inputs\.cache == 'true'$/m);

  // The install step's own script, with install.sh replaced by one that says
  // which cache directory it was given.
  const install = steps.find((step) => step.includes("GITHUB_ACTION_PATH"));
  assert.match(install, /USE_CACHE: \$\{\{ inputs\.cache \}\}$/m);
  const script = install.split(/^ {6}run: \|\n/m)[1];
  const dir = mkdtempSync(join(tmpdir(), "tauri-linux-deps-"));
  try {
    writeFileSync(join(dir, "install.sh"), '#!/bin/sh\necho "[$DEB_CACHE]"\n', { mode: 0o755 });
    const given = (USE_CACHE) =>
      execFileSync("bash", ["-eo", "pipefail", "-c", script], {
        env: { PATH: process.env.PATH, HOME: "/home/me", GITHUB_ACTION_PATH: dir, USE_CACHE },
        encoding: "utf8",
      }).trim();
    assert.equal(given("true"), "[/home/me/.cache/tauri-linux-debs]");
    assert.equal(given("false"), "[]");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a release runs only from main", () => {
  assert.match(jobs.version, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  // The others run only when version said so: skipped, it says nothing.
  for (const name of ["build-desktop", "sign-updater", "publish-release"]) {
    assert.match(jobs[name], /if: .*needs\.version\.outputs\.should_release == 'true'/, name);
  }
});

test("no checkout leaves the token in the working copy", () => {
  // No job pushes with git: gh takes the token from its own step.
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const jobs = jobsOf(readFileSync(new URL(file, dir), "utf8"));
    for (const [name, job] of Object.entries(jobs)) {
      for (const step of stepsOf(job).filter((s) => s.includes("actions/checkout@"))) {
        assert.match(step, /^ {10}persist-credentials: false$/m, `${file}: ${name}`);
      }
    }
  }
});

test("every workflow installs the Rust version of rust-toolchain.toml", () => {
  // `stable` moves on its own: a new Rust would reach main, or a release,
  // without a pull request that tried it.
  assert.match(read("rust-toolchain.toml"), /^channel = "\d+\.\d+\.\d+"$/m);
  const dir = new URL("../.github/workflows/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const text = withoutComments(readFileSync(new URL(file, dir), "utf8"));
    assert.doesNotMatch(text, /rust-toolchain@|\btoolchain: |cargo \+/, file);
    for (const [, args] of text.matchAll(/rustup toolchain install(.*)$/gm)) {
      assert.doesNotMatch(args, / (?!--profile minimal|--)\S*(stable|beta|nightly|\d+\.\d+)/, file);
    }
  }
});
