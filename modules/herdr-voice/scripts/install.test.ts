// The release's installer, install.sh (add-curl-installer design 2 and 3): the template with a version written in,
// run by `sh` against a local HTTP server that serves a release's zip and SHA256SUMS, with a PATH of only the tools
// the script may use, a fake herdr-app and, in one case, a fake gh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { installerTemplate, renderInstaller } from "../../../scripts/lib/release.ts";
import { makeTree } from "../../../scripts/lib/fixture.ts";

const root = new URL("../../../", import.meta.url).pathname;
const template = readFileSync(join(root, installerTemplate), "utf8");
const version = "0.9.0";
const script = renderInstaller(template, version, "0.8.0");
const zipName = `herdr-voice-${version}.zip`;

/** The programs the script may run, linked into the test's PATH from this one. */
const tools = ["uname", "mktemp", "rm", "mv", "mkdir", "curl", "sha256sum", "unzip", "awk"];

function which(tool: string): string {
  const r = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  assert.equal(r.status, 0, `${tool} is needed for these tests`);
  return r.stdout.trim();
}

function executable(file: string, body: string): void {
  writeFileSync(file, `#!${which("sh")}\n${body}`);
  chmodSync(file, 0o755);
}

interface Box {
  dir: string;
  home: string;
  herdrHome: string;
  tmp: string;
  bin: string;
  release: string;
  checkLog: string;
}

/** A home, a temp folder, a bin folder with the tools and a fake herdr-app, and a release folder with a zip of `files`. */
function box(files: Record<string, string> = { "mod.json": `{"version": "${version}"}`, "main.js": "// new\n" }): Box {
  // makeTree removes the folder when the tests end.
  const dir = makeTree({});
  const b: Box = {
    dir,
    home: join(dir, "home"),
    herdrHome: join(dir, "home/.config/herdr-app"),
    tmp: join(dir, "tmp"),
    bin: join(dir, "bin"),
    release: join(dir, "release"),
    checkLog: join(dir, "checks.log"),
  };
  for (const d of [b.home, b.tmp, b.bin, b.release, join(dir, "zipped")]) mkdirSync(d, { recursive: true });
  for (const t of tools) symlinkSync(which(t), join(b.bin, t));
  // herdr-app check: logs the folder it checks and passes when it holds a mod.json, unless FAKE_CHECK says fail.
  executable(join(b.bin, "herdr-app"), `[ "$1" = check ] || exit 2\necho "$2" >> "${b.checkLog}"\n[ "\${FAKE_CHECK:-pass}" = pass ] && [ -f "$2/mod.json" ]\n`);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "zipped", name), text);
  const zip = spawnSync(which("zip"), ["-q", "-r", join(b.release, zipName), "."], { cwd: join(dir, "zipped") });
  assert.equal(zip.status, 0, String(zip.stderr));
  sums(b);
  return b;
}

/** Writes the release's SHA256SUMS for its zip, or with `sum` instead of its checksum. */
function sums(b: Box, sum?: string): void {
  const real = createHash("sha256").update(readFileSync(join(b.release, zipName))).digest("hex");
  writeFileSync(join(b.release, "SHA256SUMS"), `${sum ?? real}  ${zipName}\n${"0".repeat(64)}  install.sh\n`);
}

/** Runs the script with `sh`, serving the release folder over HTTP, with only the box's PATH. */
async function install(b: Box, env: Record<string, string | undefined> = {}, text = script): Promise<{ status: number; out: string; err: string }> {
  const server = createServer((req, res) => {
    const file = join(b.release, (req.url ?? "/").slice(1));
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  try {
    const child = spawn(which("sh"), ["-s"], {
      // A variable given as undefined is left out.
      env: Object.fromEntries(Object.entries({ PATH: b.bin, HOME: b.home, TMPDIR: b.tmp, HERDR_VOICE_INSTALL_BASE: `http://127.0.0.1:${port}`, ...env }).filter((e): e is [string, string] => e[1] !== undefined)),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.stdin.end(text);
    const status = await new Promise<number>((done) => child.on("close", (code) => done(code ?? 1)));
    return { status, out, err };
  } finally {
    server.close();
  }
}

/** Every path under `dir`, relative to it, sorted. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

test("a good install puts the release in mods/herdr-voice, checks it and says what to do next", async () => {
  const b = box();
  const r = await install(b);
  assert.equal(r.status, 0, r.err);
  const target = join(b.herdrHome, "mods/herdr-voice");
  assert.deepEqual(tree(target), ["main.js", "mod.json"]);
  assert.match(r.out, /Checksum matches SHA256SUMS/);
  assert.match(r.out, /Build provenance not checked: gh is not installed/);
  assert.match(r.out, /Restart Herdr App/);
  assert.match(r.out, /"Voice: setup"/);
  // herdr-app checked the new mod once, before it was moved into place.
  assert.equal(readFileSync(b.checkLog, "utf8").trim().split("\n").length, 1);
  // No stray files: only mods/ in the Herdr home, nothing in the temp folder.
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/main.js", "mods/herdr-voice/mod.json"]);
  assert.deepEqual(tree(b.tmp), []);
});

test("HERDR_APP_HOME chooses the Herdr home", async () => {
  const b = box();
  const other = join(b.dir, "other-herdr");
  const r = await install(b, { HERDR_APP_HOME: other });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(tree(join(other, "mods/herdr-voice")), ["main.js", "mod.json"]);
  assert.ok(!existsSync(b.herdrHome));
});

test("a checksum mismatch is refused and changes nothing", async () => {
  const b = box();
  sums(b, "f".repeat(64));
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /checksum of herdr-voice-0\.9\.0\.zip does not match SHA256SUMS/);
  assert.match(r.err, /nothing was installed/);
  assert.ok(!existsSync(b.herdrHome));
  assert.deepEqual(tree(b.tmp), []);
});

test("a SHA256SUMS without the zip is refused", async () => {
  const b = box();
  writeFileSync(join(b.release, "SHA256SUMS"), `${"0".repeat(64)}  install.sh\n`);
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /SHA256SUMS has no line for herdr-voice-0\.9\.0\.zip/);
  assert.ok(!existsSync(b.herdrHome));
});

test("a reinstall replaces the old folder with exactly the new release and leaves nothing behind", async () => {
  const b = box();
  const target = join(b.herdrHome, "mods/herdr-voice");
  mkdirSync(join(target, "lib"), { recursive: true });
  writeFileSync(join(target, "mod.json"), `{"version": "0.1.0"}`);
  writeFileSync(join(target, "lib/old.js"), "// old\n");
  writeFileSync(join(b.herdrHome, "mods/other-mod"), "kept");
  const r = await install(b);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /Replaced the herdr-voice/);
  assert.deepEqual(tree(target), ["main.js", "mod.json"]);
  assert.equal(readFileSync(join(target, "main.js"), "utf8"), "// new\n");
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/main.js", "mods/herdr-voice/mod.json", "mods/other-mod"]);
  assert.deepEqual(tree(b.tmp), []);
});

test("a failing herdr-app check keeps the old install as it was", async () => {
  const b = box();
  const target = join(b.herdrHome, "mods/herdr-voice");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "mod.json"), `{"version": "0.1.0"}`);
  const r = await install(b, { FAKE_CHECK: "fail" });
  assert.equal(r.status, 1);
  assert.match(r.err, /herdr-app check failed on the new mod; nothing was changed/);
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/mod.json"]);
  assert.equal(readFileSync(join(target, "mod.json"), "utf8"), `{"version": "0.1.0"}`);
});

test("without herdr-app on PATH it says where to get it and writes nothing", async () => {
  const b = box();
  spawnSync(which("rm"), [join(b.bin, "herdr-app")]);
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /herdr-app is not on your PATH/);
  assert.match(r.err, /https:\/\/herdr\.dev\/download/);
  assert.ok(!existsSync(b.herdrHome));
  assert.deepEqual(tree(b.tmp), []);
});

test("it stops on a system other than Linux", async () => {
  const b = box();
  spawnSync(which("rm"), [join(b.bin, "uname")]);
  executable(join(b.bin, "uname"), `[ "$1" = -s ] && echo Darwin || echo arm64\n`);
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /runs on Linux only \(this is Darwin\)/);
  assert.ok(!existsSync(b.herdrHome));
});

test("a recent, logged-in gh verifies the build provenance; a failure stops the install", async () => {
  const b = box();
  const log = join(b.dir, "gh.log");
  executable(join(b.bin, "gh"), `echo "$*" >> "${log}"\n[ "$1" = --version ] && echo "gh version 2.50.0 (2026-01-01)"\nexit 0\n`);
  const ok = await install(b);
  assert.equal(ok.status, 0, ok.err);
  assert.match(ok.out, /Build provenance verified/);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /^auth status --hostname github\.com$/m);
  assert.match(calls, /^attestation verify \S+herdr-voice-0\.9\.0\.zip -R dafrick\/herdr-voice --hostname github\.com$/m);
  const failing = box();
  executable(join(failing.bin, "gh"), `case "$1" in\n  --version) echo "gh version 2.50.0 (2026-01-01)" ;;\n  attestation) exit 1 ;;\nesac\n`);
  const r = await install(failing);
  assert.equal(r.status, 1);
  assert.match(r.err, /could not verify the build provenance/);
  assert.doesNotMatch(r.err, /not built by/);
  assert.match(r.err, /HERDR_VOICE_SKIP_PROVENANCE=1/);
  assert.ok(!existsSync(failing.herdrHome));
  // The documented way past it: the install goes ahead and says it skipped the check.
  const skipped = await install(failing, { HERDR_VOICE_SKIP_PROVENANCE: "1" });
  assert.equal(skipped.status, 0, skipped.err);
  assert.match(skipped.out, /Build provenance not checked: HERDR_VOICE_SKIP_PROVENANCE=1/);
  assert.deepEqual(tree(join(failing.herdrHome, "mods/herdr-voice")), ["main.js", "mod.json"]);
});

test("an old gh is skipped, not required", async () => {
  const b = box();
  executable(join(b.bin, "gh"), `[ "$1" = --version ] && echo "gh version 2.40.1 (2023-12-01)"\n`);
  const r = await install(b);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /gh 2\.40\.1 is older than 2\.49/);
});

test("a download cut off midway runs nothing", async () => {
  const b = box();
  // Cut inside main's body: the function is never closed, so sh stops with a syntax error before running it.
  const cut = script.slice(0, script.indexOf("mkdir -p"));
  const r = await install(b, {}, cut);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.out, /Installing herdr-voice/);
  assert.deepEqual(tree(b.tmp), []);
});

test("the template itself refuses to run", async () => {
  const b = box();
  const r = await install(b, {}, template);
  assert.equal(r.status, 1);
  assert.match(r.err, /this is the installer's template/);
});

/** Replaces mv in the box with a shim: `body` runs first with the source in $1 and the destination in $2. */
function mvShim(b: Box, body: string): void {
  const real = which("mv");
  spawnSync(which("rm"), [join(b.bin, "mv")]);
  executable(join(b.bin, "mv"), `${body}\nexec "${real}" "$@"\n`);
}

/** An existing install with a file of the person's own. */
function oldInstall(b: Box): string {
  const target = join(b.herdrHome, "mods/herdr-voice");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "mod.json"), `{"version": "0.1.0"}`);
  writeFileSync(join(target, "userfile"), "mine");
  return target;
}

test("when the new mod cannot be moved into place, the old install is put back", async () => {
  const b = box();
  const target = oldInstall(b);
  // Fail only the move of the new mod (out of the install folder, named herdr-voice) into place.
  mvShim(b, `case "$1" in */.herdr-voice-install.*/herdr-voice) echo "mv: refused" >&2; exit 1 ;; esac`);
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /could not move the new mod into/);
  assert.deepEqual(tree(target), ["mod.json", "userfile"]);
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/mod.json", "mods/herdr-voice/userfile"]);
});

test("when nothing can be moved back, the old install is kept and the script says where", async () => {
  const b = box();
  oldInstall(b);
  // Fail every move out of the install folder: the new mod's, and the old install's way back.
  mvShim(b, `case "$1" in */.herdr-voice-install.*) echo "mv: refused" >&2; exit 1 ;; esac`);
  const r = await install(b);
  assert.equal(r.status, 1);
  const kept = r.err.match(/old install is kept in ([^;\s]+)/)?.[1];
  assert.ok(kept, r.err);
  assert.equal(readFileSync(join(kept, "userfile"), "utf8"), "mine");
  assert.ok(kept.startsWith(b.herdrHome));
});

test("a signal between the two renames neither stops the swap nor loses the old install", async () => {
  const b = box();
  const target = oldInstall(b);
  // Right after the old install is moved aside, the script gets TERM, then HUP and INT.
  mvShim(b, `case "$2" in */previous) "${which("mv")}" "$@" || exit 1; kill -TERM $PPID; kill -HUP $PPID; kill -INT $PPID; exit 0 ;; esac`);
  const r = await install(b);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(tree(target), ["main.js", "mod.json"]);
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/main.js", "mods/herdr-voice/mod.json"]);
});

test("by default it downloads the release's URL over HTTPS only, with TLS 1.2 or newer", async () => {
  const b = box();
  const log = join(b.dir, "curl.log");
  spawnSync(which("rm"), [join(b.bin, "curl")]);
  executable(join(b.bin, "curl"), `echo "$*" >> "${log}"\nexit 22\n`);
  const r = await install(b, { HERDR_VOICE_INSTALL_BASE: undefined });
  assert.equal(r.status, 1);
  assert.match(readFileSync(log, "utf8"), /--proto =https --tlsv1\.2 .*https:\/\/github\.com\/dafrick\/herdr-voice\/releases\/download\/herdr-voice-v0\.9\.0\/herdr-voice-0\.9\.0\.zip$/m);
  assert.doesNotMatch(r.out, /HERDR_VOICE_INSTALL_BASE/);
  assert.ok(!existsSync(b.herdrHome));
});

test("HERDR_VOICE_INSTALL_BASE says it is for tests, and allows plain http only on this machine", async () => {
  const b = box();
  const ok = await install(b);
  assert.equal(ok.status, 0, ok.err);
  assert.match(ok.out, /Using HERDR_VOICE_INSTALL_BASE=http:\/\/127\.0\.0\.1:\d+ \(for tests only\)/);
  const remote = await install(box(), { HERDR_VOICE_INSTALL_BASE: "http://example.com/release" });
  assert.equal(remote.status, 1);
  assert.match(remote.err, /HERDR_VOICE_INSTALL_BASE must be an https URL, or http on 127\.0\.0\.1 or localhost/);
});

test("an unset HOME, or a relative HERDR_APP_HOME, is refused before anything is downloaded", async () => {
  const b = box();
  const noHome = await install(b, { HOME: undefined });
  assert.equal(noHome.status, 1);
  assert.match(noHome.err, /HOME is not set to an absolute path/);
  const relative = await install(b, { HERDR_APP_HOME: "herdr" });
  assert.equal(relative.status, 1);
  assert.match(relative.err, /HERDR_APP_HOME must be an absolute path \(it is herdr\)/);
  assert.doesNotMatch(relative.out, /Installing/);
  assert.deepEqual(tree(b.tmp), []);
});

test("an http base with userinfo is refused, so plain http really stays on this machine", async () => {
  for (const base of ["http://127.0.0.1:1@example.com/release", "http://localhost@example.com/release"]) {
    const r = await install(box(), { HERDR_VOICE_INSTALL_BASE: base });
    assert.equal(r.status, 1, base);
    assert.match(r.err, /HERDR_VOICE_INSTALL_BASE must be an https URL, or http on 127\.0\.0\.1 or localhost/);
    assert.doesNotMatch(r.out, /Installing/);
  }
});

test("a first move that fails halfway (another filesystem) leaves the old install in place and says nothing is changed", async () => {
  const b = box();
  const target = oldInstall(b);
  // mv across filesystems copies first: the copy stops after a part, and the original stays where it was.
  mvShim(b, `case "$2" in */previous) mkdir -p "$2/partial"; echo "mv: no space left" >&2; exit 1 ;; esac`);
  const r = await install(b);
  assert.equal(r.status, 1);
  assert.match(r.err, /could not move the old mod out of \S+; nothing was changed/);
  assert.doesNotMatch(r.err, /kept in|is back in/);
  assert.deepEqual(tree(b.herdrHome), ["mods", "mods/herdr-voice", "mods/herdr-voice/mod.json", "mods/herdr-voice/userfile"]);
  assert.deepEqual(tree(target), ["mod.json", "userfile"]);
});
