// deps-check: cargo-deny with the repo's deny.toml over each workspace, and pnpm audit over each pnpm lock file.
// Everything runs offline: a fake GPL crate as a path dependency, a fake crates.io crate from a vendored source, a
// fake RustSec database, and a fake npm registry on loopback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { checkDeps, serviceGgmlProblems, workerAwsLcProblems } from "./deps.ts";
import { writeTree, cleanGitEnv } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";
import { repoRoot } from "../lib/repo.ts";

const policy = readFileSync(join(repoRoot, "deny.toml"), "utf8");

// cargo-deny keeps each advisory database in `<db-path>/<name>-<hash of the URL>`; this is the folder for the URL
// below (it is printed when the folder is missing, should a cargo-deny update change it).
const dbUrl = "https://example.invalid/advisory-db";
const dbFolder = "advisory-db-79ba8843f8f3e7ce";

const advisory = `\`\`\`toml
[advisory]
id = "RUSTSEC-2099-0001"
package = "fakevuln"
date = "2099-01-01"
url = "https://example.invalid/advisory"

[versions]
patched = [">= 1.0.1"]
\`\`\`

# Fake advisory for a test

A synthetic advisory against a synthetic crate.
`;

/** A repo with the real policy, pointed at a local advisory database, and one module workspace. */
function policyTree(extraDeps: string, files: Record<string, string> = {}): string {
  const root = goodTree();
  const db = join(root, "dbs", dbFolder);
  writeTree(root, {
    // Offline there is no index to look up yanked versions, so that one setting is off here.
    "deny.toml": policy
      .replace("[advisories]", `[advisories]\ndb-path = "${join(root, "dbs")}"\ndb-urls = ["${dbUrl}"]`)
      .replace('yanked = "deny"', 'yanked = "allow"'),
    "modules/demo/Cargo.toml": manifest.replace("[workspace]", `[dependencies]\n${extraDeps}\n[workspace]`),
    [`dbs/${dbFolder}/crates/fakevuln/RUSTSEC-2099-0001.md`]: advisory,
    ...files,
  });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: db,
      stdio: "ignore",
      env: cleanGitEnv(),
    });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "fake advisory database");
  execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: join(root, "modules/demo"), stdio: "ignore" });
  return root;
}

const gplCrate = {
  "modules/demo/gpl/Cargo.toml": '[package]\nname = "gpl-thing"\nversion = "0.1.0"\nedition = "2024"\nlicense = "GPL-3.0-only"\npublish = false\n',
  "modules/demo/gpl/src/lib.rs": "",
};

const vendoredVuln = {
  "modules/demo/.cargo/config.toml": '[source.crates-io]\nreplace-with = "vendored"\n\n[source.vendored]\ndirectory = "vendor"\n',
  "modules/demo/vendor/fakevuln/Cargo.toml": '[package]\nname = "fakevuln"\nversion = "1.0.0"\nedition = "2021"\nlicense = "MIT"\n',
  "modules/demo/vendor/fakevuln/src/lib.rs": "",
  "modules/demo/vendor/fakevuln/.cargo-checksum.json": '{"files":{},"package":null}',
};

const rules = (problems: { file: string; rule: string }[]) => problems.map((p) => `${p.file}: ${p.rule}`);

test("passes on a workspace whose dependencies meet the policy, and says pnpm audit had nothing to check", () => {
  const root = policyTree("");
  const result = checkDeps(root, { offline: true });
  assert.deepEqual(rules(result.problems), []);
  assert.deepEqual(result.notes, ["deps-check: no package.json yet, nothing for pnpm audit to check"]);
});

test("fails on a GPL-3.0 dependency and names it", () => {
  const root = policyTree('gpl-thing = { path = "gpl" }', gplCrate);
  const problems = checkDeps(root, { offline: true }).problems;
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: deps.cargo-deny"]);
  assert.match(problems[0].output ?? "", /GPL-3\.0-only/);
  assert.match(problems[0].output ?? "", /gpl-thing/);
});

test("fails on a crate with a known advisory and names the crate and advisory", () => {
  const root = policyTree('fakevuln = "1.0.0"', vendoredVuln);
  const problems = checkDeps(root, { offline: true }).problems;
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: deps.cargo-deny"]);
  assert.match(problems[0].output ?? "", /RUSTSEC-2099-0001/);
  assert.match(problems[0].output ?? "", /fakevuln/);
});

/** A fake npm registry on loopback, in a worker so it answers while the check waits for pnpm. */
async function fakeRegistry(): Promise<{ url: string; stop: () => Promise<number> }> {
  const worker = new Worker(
    `const http = require("node:http");
     const { parentPort } = require("node:worker_threads");
     const advisory = { "left-pad": [{ id: 1, url: "https://example.invalid/advisory", title: "Fake advisory",
       severity: "high", vulnerable_versions: "<=1.3.0", cwe: [], cvss: { score: 7, vectorString: null } }] };
     const server = http.createServer((req, res) => {
       req.resume();
       req.on("end", () => {
         res.writeHead(200, { "content-type": "application/json" });
         res.end(JSON.stringify(req.url.includes("/security/") ? advisory : {}));
       });
     });
     server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));`,
    { eval: true },
  );
  const port = await new Promise<number>((resolve) => worker.once("message", resolve));
  return { url: `http://127.0.0.1:${port}/`, stop: () => worker.terminate() };
}

const leftPadLock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      left-pad:
        specifier: 1.3.0
        version: 1.3.0

packages:

  left-pad@1.3.0:
    resolution: {integrity: sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQEnTSwGM9E6VsH/jUpxw+Szx+LXT3DOtNeyOXzWpV9Bfhw==}

snapshots:

  left-pad@1.3.0: {}
`;

test("fails on an npm package with a known advisory and names the package and advisory", async () => {
  const root = policyTree("", {
    "package.json": '{ "name": "x", "private": true, "devDependencies": { "left-pad": "1.3.0" } }\n',
    "pnpm-lock.yaml": leftPadLock,
  });
  const registry = await fakeRegistry();
  try {
    const { problems, notes } = checkDeps(root, { offline: true, registry: registry.url });
    assert.deepEqual(notes, []);
    assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}: ${p.message}`), [
      "pnpm-lock.yaml: deps.pnpm-audit: left-pad 1.3.0: Fake advisory (high, https://example.invalid/advisory)",
    ]);
  } finally {
    await registry.stop();
  }
});

test("fails on a package.json that has no lock file to audit", () => {
  const root = policyTree("", { "modules/demo/clients/ts/package.json": '{ "name": "client", "private": true }\n' });
  assert.deepEqual(rules(checkDeps(root, { offline: true }).problems), ["modules/demo/clients/ts/package.json: deps.pnpm-audit"]);
});

test("the service package depends on no crate that bundles ggml; the worker may (isolate-speech-engine design 1)", () => {
  // `cargo tree -p earful -e normal,build --prefix none` lines: a crate, its version, and for a path crate its folder.
  const clean = "earful v0.1.2 (/repo/modules/earful/crates/earful)\nserde v1.0.230\nearful-engine-ipc v0.1.2 (/repo/x)\n";
  assert.deepEqual(serviceGgmlProblems(clean), []);
  const engine = `${clean}transcribe-cpp v0.6.0\ntranscribe-cpp-sys v0.6.0\n`;
  assert.deepEqual(serviceGgmlProblems(engine), ["earful depends on transcribe-cpp-sys, which bundles ggml: only earful-transcribe may"]);
  assert.match(serviceGgmlProblems(`${clean}whisper-rs-sys v0.14.1\n`).join(), /whisper-rs-sys, which bundles ggml/);
  assert.match(serviceGgmlProblems(`${clean}llama-cpp-sys-2 v0.1.100\n`).join(), /llama-cpp-sys-2/);
  // Each named once, however often the tree repeats it.
  assert.equal(serviceGgmlProblems(`${engine}transcribe-cpp-sys v0.6.0\n`).length, 1);
});

test("the worker depends on no aws-lc-sys: it never makes a network connection (isolate-speech-engine design 1)", () => {
  const clean = "earful-transcribe v0.1.2 (/repo/modules/earful/crates/earful-transcribe)\ntranscribe-cpp-sys v0.6.0\nlibc v0.2.180\n";
  assert.deepEqual(workerAwsLcProblems(clean), []);
  assert.deepEqual(workerAwsLcProblems(`${clean}aws-lc-sys v0.40.0\n`), ["earful-transcribe depends on aws-lc-sys: the worker has no TLS and no network"]);
  // A crate whose name only starts so is another crate.
  assert.deepEqual(workerAwsLcProblems(`${clean}aws-lc-sys-extra v1.0.0\n`), []);
  assert.equal(workerAwsLcProblems(`${clean}aws-lc-sys v0.40.0\naws-lc-sys v0.40.0\n`).length, 1);
});
