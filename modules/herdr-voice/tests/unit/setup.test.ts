// Setup and placement helpers (mod/lib/install.js, placement.js, leader.js, keys.js, practice.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { EarfulUpdate, InstallError, archiveProblem, earfulStep, installEarful, lockVersion, parseLock, platformKey, updateEarful, updateOffer, whatIsMissing } from "../../mod/lib/install.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { JOURNEY, testRelease } from "../../mod/lib/journey.js";
// @ts-expect-error -- the journeys' copy of it, plain JavaScript without types
import { JOURNEY as journeyMode, testRelease as journeyTestRelease } from "../journeys/overlay/lib/journey.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { BUILT_IN, copyName, copyTitle, isCopy, micIn, placeMic, tabNode, withMic, withoutMic } from "../../mod/lib/placement.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { KeyError, inUse, keyChoices, keyErrorText, keyLabel, keyStatus, normalKey, withBinding, withToggleKey, writeToggleKey } from "../../mod/lib/keys.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { footerLines } from "../../mod/lib/footer.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { FLAT_MS, FlatWatch, acceptDevices, downloadFailure, endPractice, largerModel, mayTestDevices } from "../../mod/lib/practice.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { deviceRows } from "../../mod/lib/devicetest.js";

const sha = "a".repeat(64);
const lock = {
  version: "0.2.0",
  protocol: "1.0.0",
  assets: {
    "linux-x86_64": { url: "https://github.com/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz", sha256: sha },
    "linux-aarch64": { url: "https://github.com/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-aarch64.tar.gz", sha256: sha },
  },
};

test("the lock file must name exactly the locked release's tarballs on Earful's releases", () => {
  assert.equal(parseLock(JSON.stringify(lock)).version, "0.2.0");
  const base = "https://github.com/dafrick/herdr-voice/releases/download/";
  const bad = (url: string) => ({ ...lock, assets: { "linux-x86_64": { url, sha256: sha } } });
  for (const url of [
    "http://127.0.0.1:4100/e.tar.gz",
    "https://example.com/e.tar.gz",
    // Dot segments that a prefix test lets through, plain and percent-encoded.
    `${base}../../../../evil/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz`,
    `${base}earful-v0.2.0/../../../../../evil/earful-0.2.0-linux-x86_64.tar.gz`,
    `${base}%2e%2e/%2e%2e/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz`,
    `${base}./earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz`,
    // Another host, user info, port, query, fragment, case.
    "https://github.com.evil.example/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz",
    "https://github.com@evil.example/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz",
    "https://github.com:8443/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz",
    `${base}earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz?x=1`,
    `${base}earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz#x`,
    "HTTPS://GITHUB.COM/dafrick/herdr-voice/releases/download/earful-v0.2.0/earful-0.2.0-linux-x86_64.tar.gz",
    // Another release, another platform's tarball, another file of the release.
    `${base}earful-v0.1.0/earful-0.1.0-linux-x86_64.tar.gz`,
    `${base}earful-v0.2.0/earful-0.2.0-linux-aarch64.tar.gz`,
    `${base}earful-v0.2.0/SHA256SUMS`,
  ]) {
    assert.throws(() => parseLock(JSON.stringify(bad(url))), /bad entry for linux-x86_64/, url);
  }
  assert.throws(() => parseLock(JSON.stringify({ ...lock, version: "0.2" })), /broken/);
  assert.throws(() => parseLock(JSON.stringify({ ...lock, version: "0.2.0\n" })), /broken/);
  assert.throws(() => parseLock(JSON.stringify({ ...lock, protocol: " 1.0.0" })), /broken/);
  assert.throws(() => parseLock("{"), /broken/);
  assert.equal(platformKey("x86_64\n"), "linux-x86_64");
  assert.equal(platformKey("riscv64"), null);
});

test("the shipped mod has no journey hooks: no loopback release, no journey mode", () => {
  assert.equal(JOURNEY, false);
  assert.equal(testRelease("http://127.0.0.1:4100/e.tar.gz"), false);
  const local = { ...lock, assets: { "linux-x86_64": { url: "http://127.0.0.1:4100/e.tar.gz", sha256: sha } } };
  assert.throws(() => parseLock(JSON.stringify(local)), /bad entry/);
});

test("the journeys' copy of the mod accepts only a loopback fixture server's files", () => {
  for (const url of ["http://127.0.0.1:4100/e.tar.gz", "http://127.0.0.1:1/missing.tar.gz"]) assert.equal(journeyTestRelease(url), true, url);
  for (const url of ["https://127.0.0.1:4100/e.tar.gz", "http://127.0.0.1:4100/a/e.tar.gz", "http://127.0.0.1:4100/..", "http://127.0.0.1:4100/.", "http://127.0.0.2:4100/e", "http://127.0.0.1/e", "http://127.0.0.1:4100/e?x"]) {
    assert.equal(journeyTestRelease(url), false, url);
  }
  assert.equal(journeyMode, true);
});

/** A fake `exec` that records commands; `answers(cmd, args)` gives the result. */
function fakeExec(answers: (cmd: string, args: string[]) => { code?: number; stdout?: string; stderr?: string } | undefined) {
  const calls: string[][] = [];
  const exec = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const a = answers(cmd, args) ?? {};
    return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  };
  return { exec, calls };
}

const work = "/d/earful/bin/.install-abc123";
const listing = [
  "drwxr-xr-x 0/0         0 2026-12-16 00:00 earful-0.2.0-linux-x86_64/",
  "-rwxr-xr-x 0/0  31000000 2026-12-16 00:00 earful-0.2.0-linux-x86_64/earful",
  "drwxr-xr-x 0/0         0 2026-12-16 00:00 earful-0.2.0-linux-x86_64/libexec/",
].join("\n");

/** The answers of a good install; `over` changes some. */
function machine(over: (cmd: string, args: string[]) => { code?: number; stdout?: string; stderr?: string } | undefined = () => undefined) {
  return fakeExec((cmd, args) => {
    const o = over(cmd, args);
    if (o) return o;
    if (cmd === "uname") return { stdout: "x86_64\n" };
    // Not NixOS: no /etc/NIXOS.
    if (cmd === "test") return { code: 1 };
    if (cmd === "mktemp") return { stdout: `${work}\n` };
    if (cmd === "sha256sum") return { stdout: `${sha}  ${work}/earful.tar.gz\n` };
    if (cmd === "tar" && args[0] === "-tvzf") return { stdout: listing };
    if (cmd.endsWith("/earful")) return { stdout: JSON.stringify({ version: "0.2.0", protocol: "1.0.0" }) };
  });
}

test("install: a fresh folder, download, verify, list, unpack, check, move, then the current link", async () => {
  const steps: string[] = [];
  const { exec, calls } = machine();
  const r = await installEarful({ exec, lock, dataHome: "/d", step: (s: string) => steps.push(s) });
  assert.deepEqual(r, { bin: "/d/earful/bin/current/earful", version: "0.2.0" });
  assert.deepEqual(steps, ["download", "verify", "unpack", "check", "done"]);
  const curl = calls.find((c) => c[0] === "curl")!;
  assert.ok(curl.includes("--proto") && curl.includes("=https"), curl.join(" "));
  // Dot segments stay as they are, and a download larger than any release stops early.
  assert.ok(curl.includes("--path-as-is"), curl.join(" "));
  assert.equal(curl[curl.indexOf("--max-filesize") + 1], String(200 * 1024 * 1024));
  assert.equal(curl.at(-1), lock.assets["linux-x86_64"].url);
  const at = (pred: (c: string[]) => boolean) => calls.findIndex(pred);
  assert.ok(at((c) => c[0] === "tar" && c[1] === "-tvzf") < at((c) => c[0] === "tar" && c[1] === "-xzf"), "listed before unpacking");
  assert.ok(at((c) => c[0] === `${work}/earful/earful`) < at((c) => c[0] === "mv" && c[2] === `${work}/earful`), "checked before moving");
  assert.deepEqual(calls.find((c) => c[0] === "mv" && c[3] === "/d/earful/bin/current"), ["mv", "-T", `${work}/current`, "/d/earful/bin/current"]);
  assert.deepEqual(calls.at(-1), ["rm", "-rf", work], "only its own folder is removed");
  assert.ok(!calls.some((c) => c[0] === "rm" && c.includes("/d/earful/bin/0.2.0")), "never deletes a release in place");
});

test("install: a checksum mismatch installs nothing and says so", async () => {
  const { exec, calls } = machine((cmd) => (cmd === "sha256sum" ? { stdout: `${"b".repeat(64)}  x` } : undefined));
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => e.kind === "verify" && /failed verification/.test(e.message));
  assert.ok(!calls.some((c) => (c[0] === "tar" && c[1] === "-xzf") || c[0] === "ln"));
});

test("install: links, absolute paths and .. in the archive are refused before unpacking", async () => {
  for (const bad of [
    "lrwxrwxrwx 0/0 0 2026-12-16 00:00 earful-0.2.0/earful -> /bin/sh",
    "hrwxr-xr-x 0/0 0 2026-12-16 00:00 earful-0.2.0/x link to earful-0.2.0/earful",
    "-rwxr-xr-x 0/0 1 2026-12-16 00:00 /etc/passwd",
    "-rwxr-xr-x 0/0 1 2026-12-16 00:00 earful-0.2.0/../../.bashrc",
  ]) {
    assert.ok(archiveProblem(bad), bad);
    const { exec, calls } = machine((cmd, args) => (cmd === "tar" && args[0] === "-tvzf" ? { stdout: `${listing}\n${bad}` } : undefined));
    await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => e.kind === "unpack");
    assert.ok(!calls.some((c) => c[0] === "tar" && c[1] === "-xzf"), bad);
  }
  assert.equal(archiveProblem(listing), null);
});

test("install: a tarball with the speech engine worker builds and their hash list in libexec/ unpacks as it is", async () => {
  const workers = [
    listing,
    "-rwxr-xr-x 0/0   9000000 2026-12-16 00:00 earful-0.2.0-linux-x86_64/libexec/earful-transcribe",
    "-rwxr-xr-x 0/0   9000000 2026-12-16 00:00 earful-0.2.0-linux-x86_64/libexec/earful-transcribe-v3",
    "-rwxr-xr-x 0/0  40000000 2026-12-16 00:00 earful-0.2.0-linux-x86_64/libexec/earful-transcribe-vulkan",
    "-rw-r--r-- 0/0       300 2026-12-16 00:00 earful-0.2.0-linux-x86_64/libexec/earful-transcribe.sha256",
  ].join("\n");
  assert.equal(archiveProblem(workers), null);
  const { exec, calls } = machine((cmd, args) => (cmd === "tar" && args[0] === "-tvzf" ? { stdout: workers } : undefined));
  await installEarful({ exec, lock, dataHome: "/d" });
  // The whole folder is unpacked and moved, libexec/ with it: nothing picks files out of it.
  const unpack = calls.find((c) => c[0] === "tar" && c[1] === "-xzf");
  assert.ok(unpack && !unpack.some((a) => a.includes("libexec")), "tar unpacks everything");
  assert.ok(calls.some((c) => c[0] === "mv" && c[2] === `${work}/earful`), "the unpacked folder is moved whole");
});

test("install: a missing shared library is named, with what to install", async () => {
  const { exec, calls } = machine((cmd) =>
    cmd.endsWith("/earful")
      ? { code: 127, stderr: "/d/earful/bin/.install-abc123/earful: error while loading shared libraries: libasound.so.2: cannot open shared object file: No such file or directory\n" }
      : undefined,
  );
  await assert.rejects(
    installEarful({ exec, lock, dataHome: "/d" }),
    (e: InstanceType<typeof InstallError>) =>
      e.kind === "check" && /Earful needs libasound\.so\.2\. Install your distribution's ALSA library \(alsa-lib, libasound2\)\./.test(e.message),
  );
  assert.ok(!calls.some((c) => c[0] === "ln"));
});

test("install: on NixOS a missing ALSA library gets the Nix install line, not a distribution package", async () => {
  const { exec } = machine((cmd, args) => {
    if (cmd === "test" && args.join(" ") === "-e /etc/NIXOS") return { code: 0 };
    if (cmd.endsWith("/earful")) return { code: 127, stderr: "earful: error while loading shared libraries: libasound.so.2: cannot open shared object file\n" };
  });
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => {
    assert.equal(e.kind, "check");
    // `install`, not `add`: older Nix has only `install`, and newer Nix still takes it (gallery dry run). Nix builds
    // Earful from source, which the person should know before they wait.
    assert.equal(
      e.message,
      "Earful needs libasound.so.2. On NixOS, install Earful with Nix: nix profile install github:dafrick/herdr-voice/earful-v0.2.0#earful (it builds from source, a few minutes), then run setup again.",
    );
    assert.doesNotMatch(e.message, /alsa-lib/);
    return true;
  });
});

test("install: a binary that reports another version is not made current", async () => {
  const { exec, calls } = machine((cmd) => (cmd.endsWith("/earful") ? { stdout: JSON.stringify({ version: "0.1.0", protocol: "1.0.0" }) } : undefined));
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => e.kind === "check");
  assert.ok(!calls.some((c) => c[0] === "ln" || (c[0] === "mv" && c[2]?.endsWith("/earful"))));
});

test("install: a release whose speech engine worker is broken is refused with a message to reinstall", async () => {
  // `earful version --json` fails with `broken_install` for a missing, changed or unlisted worker build, or one of
  // another version (isolate-speech-engine design 5, 10a; task 4.5).
  const broken = {
    error: {
      code: "broken_install",
      message: "Earful's install is broken: /d/earful/bin/.install-abc123/libexec/earful-transcribe is not the build Earful was released with",
      hint: "Reinstall Earful.",
    },
  };
  const { exec, calls } = machine((cmd) => (cmd.endsWith("/earful") ? { code: 1, stdout: JSON.stringify(broken) } : undefined));
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => {
    assert.equal(e.kind, "check");
    assert.equal(e.message, "The downloaded Earful is broken, so nothing was installed. Run setup again to reinstall it.");
    assert.equal(e.detail, broken.error.message);
    return true;
  });
  assert.ok(!calls.some((c) => c[0] === "ln" || (c[0] === "mv" && c[2]?.endsWith("/earful"))));
});

test("install: a speech engine that cannot run on this system is refused without advice to reinstall", async () => {
  // A listed build that refuses to run here (seccomp, Landlock or a CPU it cannot use), or no /proc: reinstalling
  // cannot help (#234 review).
  for (const [code, message] of [
    ["worker_unavailable", "Earful's speech engine cannot run on this system: /d/libexec/earful-transcribe: it exits 1: refusing to run: no seccomp"],
    ["no_proc", "/proc is not mounted, so Earful cannot check its speech engine builds"],
  ]) {
    const out = { version: "0.2.0", error: { code, message, hint: "Reinstalling will not help" } };
    const { exec, calls } = machine((cmd) => (cmd.endsWith("/earful") ? { code: 1, stdout: JSON.stringify(out) } : undefined));
    await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => {
      assert.equal(e.kind, "check");
      assert.equal(e.message, "Earful's speech engine can't run on this system, so nothing was installed. Reinstalling won't help.");
      assert.equal(e.detail, message);
      // What is missing, in plain words, for setup to show under the message (#254 review).
      assert.equal(e.missing, whatIsMissing(message));
      assert.doesNotMatch(e.message, /setup again/);
      return true;
    });
    assert.ok(!calls.some((c) => c[0] === "ln"));
  }
});

test("install: what this system lacks for the speech engine, in one plain line (#254 review)", () => {
  const unavailable = (why: string) => `Earful's speech engine cannot run on this system: ${why}`;
  // No seccomp at all: the worker's own refusal, or the kernel without the system call (ENOSYS).
  const none = "The kernel has no seccomp, which Earful needs to keep its speech engine in a sandbox.";
  for (const why of [
    "/d/libexec/earful-transcribe: it exits 1: refusing to run: no seccomp",
    "/d/x: it exits 1: refusing to run: it cannot install its system call filter: Function not implemented (os error 38)",
  ]) {
    assert.equal(whatIsMissing(unavailable(why)), none, why);
  }
  // Seccomp there, but the filter refused (EINVAL and the like).
  assert.equal(
    whatIsMissing(unavailable("/d/x: it exits 1: refusing to run: it cannot install its system call filter: Invalid argument (os error 22)")),
    "The kernel refused the system call filter Earful uses to keep its speech engine in a sandbox.",
  );
  // Landlock there, but a rule refused.
  assert.equal(
    whatIsMissing(unavailable("/d/x: it exits 1: refusing to run: it cannot apply Landlock: not supported")),
    "The kernel's Landlock refused a rule Earful needs to protect your files.",
  );
  assert.equal(whatIsMissing(unavailable("/d/x: it ends by SIGILL, an instruction this CPU does not have")), "This computer's processor lacks instructions Earful's speech engine was built for.");
  // Either a noexec folder or a file that lost its execute permission: Earful cannot tell them apart, so both.
  assert.equal(
    whatIsMissing(unavailable("this system will not run /d/x (Permission denied (os error 13)): its folder may be on a noexec mount, or the file has lost its execute permission")),
    "This system won't run Earful's speech engine: its folder may be on a noexec mount, or the file has lost its execute permission.",
  );
  assert.equal(whatIsMissing("/proc is not mounted, so Earful cannot check its speech engine builds"), "/proc is not mounted, so Earful can't check its speech engine.");
  // Another reason: Earful's own words, without the lead, on one line.
  assert.equal(whatIsMissing(unavailable("cannot create the models folder /m (Read-only file system)\nsecond")), "Cannot create the models folder /m (Read-only file system) second.");
  assert.equal(whatIsMissing(""), null);
  assert.equal(whatIsMissing(undefined), null);
});

test("install: a file that may have lost its execute permission is not told that reinstalling won't help", async () => {
  const message = "Earful's speech engine cannot run on this system: this system will not run /d/x (Permission denied (os error 13)): its folder may be on a noexec mount, or the file has lost its execute permission";
  const out = { version: "0.2.0", error: { code: "worker_unavailable", message } };
  const { exec } = machine((cmd) => (cmd.endsWith("/earful") ? { code: 1, stdout: JSON.stringify(out) } : undefined));
  await assert.rejects(installEarful({ exec, lock, dataHome: "/d" }), (e: InstanceType<typeof InstallError>) => {
    assert.equal(e.message, "Earful's speech engine can't run on this system, so nothing was installed.");
    assert.equal(e.missing, whatIsMissing(message));
    return true;
  });
});

test("install: the same release installed by another run at once is used, not replaced", async () => {
  // Its own move fails (the folder is there) and the folder there has the same files as the checked copy.
  const { exec, calls } = machine((cmd, args) => {
    if (cmd === "mv" && args[1] === `${work}/earful`) return { code: 1 };
    if (cmd === "diff") return { code: 0 };
  });
  await installEarful({ exec, lock, dataHome: "/d" });
  assert.deepEqual(calls.find((c) => c[0] === "diff"), ["diff", "-r", `${work}/earful`, "/d/earful/bin/0.2.0"], "compared with the checked copy");
  assert.ok(!calls.some((c) => c[0] === "mv" && c[2] === "/d/earful/bin/0.2.0"), "the other run's folder is not moved aside");
  assert.ok(calls.some((c) => c[0] === "mv" && c[3] === "/d/earful/bin/current"));
});

test("install: a folder in the way that differs is moved aside, and deleted only after the switch", async () => {
  let moves = 0;
  const { exec, calls } = machine((cmd, args) => {
    if (cmd === "mv" && args[1] === `${work}/earful` && moves++ === 0) return { code: 1 };
    if (cmd === "diff") return { code: 1 };
  });
  await installEarful({ exec, lock, dataHome: "/d" });
  const aside = calls.findIndex((c) => c[0] === "mv" && c[2] === "/d/earful/bin/0.2.0" && c[3].startsWith(`${work}/old`));
  const link = calls.findIndex((c) => c[0] === "mv" && c[3] === "/d/earful/bin/current");
  const removed = calls.findIndex((c) => c[0] === "rm" && c[2] === work);
  assert.ok(aside >= 0 && aside < link && link < removed, calls.map((c) => c.join(" ")).join("\n"));
});

test("install: two runs that both find a broken folder both succeed", async () => {
  // This run loses every race: the other run moves the broken folder aside first (so this move-aside fails) and
  // then puts the same release in place (so this run's second move fails, and the comparison then matches).
  let moves = 0;
  let diffs = 0;
  const { exec, calls } = machine((cmd, args) => {
    if (cmd === "mv" && args[1] === `${work}/earful`) return { code: moves++ < 2 ? 1 : 0 };
    if (cmd === "mv" && args[1] === "/d/earful/bin/0.2.0") return { code: 1 };
    if (cmd === "diff") return { code: diffs++ === 0 ? 1 : 0 };
  });
  const r = await installEarful({ exec, lock, dataHome: "/d" });
  assert.equal(r.version, "0.2.0");
  assert.ok(calls.some((c) => c[0] === "mv" && c[3] === "/d/earful/bin/current"));
});

const outdated = { ok: true, bin: "/d/earful/bin/current/earful", version: "0.1.0", protocol: "1.0.0", outdated: { pinned: "0.2.0" } };
const isStop = (c: string[]) => c[1] === "service" && c[2] === "stop";

test("update: the old service is asked to stop only after the new release is current", async () => {
  const { exec, calls } = machine((cmd, args) => (args[0] === "service" ? { stdout: JSON.stringify({ running: false }) } : undefined));
  const r = await updateEarful({ exec, lock, dataHome: "/d", found: outdated });
  assert.deepEqual(r, { bin: "/d/earful/bin/current/earful", version: "0.2.0", stop: "stopped" });
  const switched = calls.findIndex((c) => c[0] === "mv" && c[3] === "/d/earful/bin/current");
  const stop = calls.findIndex(isStop);
  assert.ok(switched >= 0 && stop > switched, calls.map((c) => c.join(" ")).join("\n"));
  // With the Earful that was found (its CLI stops older services); once idle, not --now; its answer read.
  assert.deepEqual(calls[stop], ["/d/earful/bin/current/earful", "service", "stop", "--json"]);
});

test("update: a stop while a dictation runs says the service stops later; a failed stop says so (review of #58)", async () => {
  const answer = (a: { code?: number; stdout?: string } | "throw") => machine((cmd, args) => {
    if (args[0] !== "service") return undefined;
    if (a === "throw") throw new Error("timed out");
    return a;
  });
  const during = answer({ stdout: JSON.stringify({ running: true, stopping: true }) });
  assert.equal((await updateEarful({ exec: during.exec, lock, dataHome: "/d", found: outdated })).stop, "stopping");
  for (const a of [{ code: 1, stdout: "" }, { stdout: "not json" }, "throw"] as const) {
    const failed = answer(a);
    // Still installed: a stop that failed is not an install that failed.
    const r = await updateEarful({ exec: failed.exec, lock, dataHome: "/d", found: outdated });
    assert.deepEqual([r.version, r.stop], ["0.2.0", "failed"], JSON.stringify(a));
  }
});

test("update: a failed install leaves the running service alone; a first install has none to stop", async () => {
  const { exec, calls } = machine((cmd) => (cmd === "sha256sum" ? { stdout: `${"b".repeat(64)}  x\n` } : undefined));
  await assert.rejects(updateEarful({ exec, lock, dataHome: "/d", found: outdated }), /verification/);
  assert.equal(calls.some(isStop), false);
  const fresh = machine();
  assert.equal((await updateEarful({ exec: fresh.exec, lock, dataHome: "/d", found: { ok: false, need: "install" } })).stop, null);
  assert.equal(fresh.calls.some(isStop), false);
  // A PATH copy too old for the protocol is stopped too: the new copy takes over from it.
  const old = machine((cmd, args) => (args[0] === "service" ? { stdout: JSON.stringify({ running: false }) } : undefined));
  await updateEarful({ exec: old.exec, lock, dataHome: "/d", found: { ok: false, need: "update", found: { bin: "earful", fit: "too_old" } } });
  assert.deepEqual(old.calls.find(isStop), ["earful", "service", "stop", "--json"]);
});

test("update: a failed install check keeps what is missing for setup to show", async () => {
  const out = { version: "0.2.0", error: { code: "worker_unavailable", message: "Earful's speech engine cannot run on this system: /d/x: it exits 1: refusing to run: no seccomp" } };
  const { exec } = machine((cmd) => (cmd.endsWith("/earful") ? { code: 1, stdout: JSON.stringify(out) } : undefined));
  const update = new EarfulUpdate();
  assert.equal(await update.run({ exec, lock, dataHome: async () => "/d", found: { ok: false, need: "install" } }), false);
  assert.equal(update.failed, "Earful's speech engine can't run on this system, so nothing was installed. Reinstalling won't help.");
  assert.equal(update.missing, "The kernel has no seccomp, which Earful needs to keep its speech engine in a sandbox.");
});

test("update: a second press while one runs starts nothing (review of #58)", async () => {
  const { exec, calls } = machine((cmd, args) => (args[0] === "service" ? { stdout: JSON.stringify({ running: false }) } : undefined));
  const update = new EarfulUpdate();
  let homes = 0;
  const dataHome = async () => {
    homes++;
    await new Promise((r) => setTimeout(r, 5));
    return "/d";
  };
  const first = update.run({ exec, lock, dataHome, found: outdated });
  // Busy before its first wait, so a second Enter finds it busy.
  assert.equal(update.busy, true);
  assert.equal(await update.run({ exec, lock, dataHome, found: outdated }), false);
  assert.equal(await first, true);
  assert.deepEqual([homes, calls.filter((c) => c[0] === "curl").length, update.busy, update.stop, update.version], [1, 1, false, "stopped", "0.2.0"]);
  // A failed one keeps why, for the row and its Retry.
  const offline = machine((cmd) => (cmd === "curl" ? { code: 6, stderr: "Could not resolve host" } : undefined));
  const again = new EarfulUpdate();
  assert.equal(await again.run({ exec: offline.exec, lock, dataHome: async () => "/d", found: outdated }), false);
  assert.equal(again.failed, "The download failed");
});

test("the lock's version, for comparing with the installed Earful", () => {
  assert.equal(lockVersion(JSON.stringify(lock)), "0.2.0");
  assert.equal(lockVersion(JSON.stringify({ ...lock, version: "0.1.0-rc.2" })), "0.1.0-rc.2");
  assert.equal(lockVersion("{"), null);
  assert.equal(lockVersion(null), null);
  assert.equal(lockVersion(JSON.stringify({ version: "latest" })), null);
  assert.equal(lockVersion(JSON.stringify({ version: "01.0.0" })), null);
});

test("an out-of-date copy is ready, with the update beside it; updating, failing and taking over say so", () => {
  const ready = earfulStep(outdated, lock, { service: "0.1.0" });
  // Done: it does not hold up the later steps.
  assert.deepEqual([ready.done, ready.text, ready.note, ready.action], [true, "Earful 0.1.0 is ready", "Earful 0.2.0 is available", "Update Earful"]);
  const updating = earfulStep(outdated, lock, { service: "0.1.0", update: { step: "Downloading…" } });
  assert.deepEqual([updating.done, updating.note, updating.action], [true, "Updating Earful · Downloading…", undefined]);
  const failed = earfulStep(outdated, lock, { service: "0.1.0", update: { failed: "The download failed" } });
  assert.deepEqual([failed.done, failed.note, failed.action], [true, "Couldn't update Earful: The download failed. Dictation keeps using Earful 0.1.0.", "Retry"]);
  // Between the update and the new service's hello (review of #58): never "ready" or "Updated" yet, and never the
  // old version as updated. Right after the install `found` is still the old copy; then `service` is cleared.
  for (const [f, service] of [[outdated, "0.1.0"], [outdated, null], [{ ...outdated, version: "0.2.0", outdated: undefined }, null]] as const) {
    const gap = earfulStep(f, lock, { service, update: { stop: "stopped", version: "0.2.0" } });
    assert.deepEqual([gap.done, gap.text, gap.note, gap.action], [true, "Earful 0.2.0 is installed", "Connecting…", undefined], JSON.stringify([f.version, service]));
  }
  // Updated, but the old service still serves a dictation (or did not stop): not "ready" for the new one.
  const current = { ok: true, bin: "/d/earful/bin/current/earful", version: "0.2.0", protocol: "1.0.0" };
  const later = earfulStep(current, lock, { service: "0.1.0", update: { stop: "stopping", version: "0.2.0" } });
  assert.deepEqual([later.done, later.text, later.note], [true, "Earful 0.2.0 is installed", "It takes over when the current dictation ends."]);
  const stuck = earfulStep(current, lock, { service: "0.1.0", update: { stop: "failed", version: "0.2.0" } });
  assert.deepEqual([stuck.text, stuck.note], ["Earful 0.2.0 is installed", "The running Earful (0.1.0) didn't stop; the new one takes over when it next goes idle."]);
  // Once the new service answers, ready.
  const done = earfulStep(current, lock, { service: "0.2.0", update: { stop: "stopping", version: "0.2.0" } });
  assert.deepEqual([done.text, done.note, done.action], ["Earful 0.2.0 is ready", "Updated to Earful 0.2.0", undefined]);
  // The settings show the same words (`updateOffer`).
  assert.deepEqual(updateOffer(outdated, { service: "0.1.0" }), { text: "Earful 0.2.0 is available", action: "Update Earful" });
  assert.equal(updateOffer(current, { service: "0.2.0" }), null);
});

test("the Earful step names install, update and newer", () => {
  assert.equal(earfulStep({ ok: true, version: "0.2.0" }, lock).done, true);
  // Installed, but not running (stopped, or gone while setup is open): setup starts it (review of #46, new 2).
  const stopped = earfulStep({ ok: true, version: "0.2.0" }, lock, { running: false });
  assert.deepEqual([stopped.done, stopped.title, stopped.action, stopped.text], [undefined, "Start the dictation service", "Start Earful", "Earful 0.2.0 is installed but not running."]);
  const install = earfulStep({ ok: false, need: "install" }, lock);
  assert.equal(install.action, "Install");
  // The row's title already says "Install the dictation service"; its text says what the click does.
  // It says why the service is needed (owner feedback on rc.1), then what the click does.
  assert.equal(install.why, "Earful, a separate local service, turns your speech into text on this machine. No audio leaves it.");
  assert.equal(install.text, `${install.why} Downloads Earful 0.2.0 and checks it. No root needed.`);
  const old = earfulStep({ ok: false, need: "update", found: { version: "0.1.0", fit: "too_old" } }, lock);
  assert.deepEqual([old.action, old.text], ["Update Earful", "Earful 0.1.0 is too old; herdr-voice needs Earful 0.2.0"]);
  assert.equal(earfulStep({ ok: false, need: "update", found: { version: "9.0.0", fit: "too_new" } }, lock).action, undefined);
  const unpinned = earfulStep({ ok: false, need: "install" }, null);
  assert.deepEqual([unpinned.action, unpinned.text], [null, `${install.why} No Earful release is pinned yet; put \`earful\` on your PATH.`]);
});

const layout = {
  id: "root",
  type: "row",
  children: [{ id: "side", type: "block", content: { mod: "spaces" } }, { id: "main", type: "block", content: { tab: "active" }, floating: [{ id: "board", content: { mod: "board" } }] }],
};

test("placement: the mic floats over the tab node, bottom right, and comes out again", () => {
  assert.equal(tabNode(layout).id, "main");
  assert.equal(micIn(layout), null);
  const shown = withMic(layout);
  assert.equal(micIn(shown), "shown");
  assert.deepEqual(tabNode(shown).floating.at(-1), { id: "herdr-voice-mic", content: { mod: "herdr-voice", props: {} }, edge: "bottom", align: "end" });
  assert.equal(tabNode(shown).floating.length, 2, "other floats stay");
  assert.equal(micIn(withMic(shown, { hidden: true })), "hidden");
  assert.equal(tabNode(withMic(shown, { hidden: true })).floating.length, 2, "the mic is replaced, not added twice");
  assert.deepEqual(withoutMic(shown), layout);
  assert.equal(micIn(layout), null, "the original is not changed");
  assert.throws(() => withMic({ id: "r", type: "block", content: { mod: "x" } }), /no terminals/);
  assert.deepEqual([BUILT_IN.includes("main"), copyName("main"), copyTitle("main")], [true, "main-herdr-voice", "Herdr + mic"]);
});

test("keys: the default when free, alternatives when taken, the person's file kept", () => {
  assert.deepEqual(keyStatus([{ section: "global", keys: "ctrl-space", action: "herdr-voice.toggle" }]), { bound: "ctrl-space" });
  assert.equal(keyStatus([]).free[0], "ctrl-space");
  const taken = keyStatus([{ section: "terminal", keys: "ctrl-space", action: "send:x" }]);
  assert.deepEqual(taken.taken, { keys: "ctrl-space", action: "send:x" });
  assert.equal(taken.free[0], "ctrl-alt-space");
  // Setup names the key, not the action id that holds it.
  assert.equal(inUse(taken.taken.keys), "Ctrl+Space is already in use; pick another key.");
  const file = '{\n  "global": {\n    "ctrl-t": "tab.new"\n  },\n  "terminal": { "ctrl-c": "terminal" }\n}\n';
  const text = withBinding(file, "ctrl-alt-space");
  assert.deepEqual(JSON.parse(text), { global: { "ctrl-t": "tab.new", "ctrl-alt-space": "herdr-voice.toggle" }, terminal: { "ctrl-c": "terminal" } });
  // One line added; every other line as the person wrote it.
  assert.deepEqual(text.split("\n").filter((l) => !file.split("\n").includes(l)), ['    "ctrl-alt-space": "herdr-voice.toggle",']);
  assert.throws(() => withBinding('{"global": {"ctrl-space": "send:x"}}', "ctrl-space"), (e: { kind?: string }) => e.kind === "in_use");
  assert.equal(withBinding('{"global": {"ctrl-space": "herdr-voice.toggle"}}', "ctrl-space"), '{"global": {"ctrl-space": "herdr-voice.toggle"}}');
  assert.deepEqual(JSON.parse(withBinding('{"terminal": {"ctrl-c": "terminal"}}', "f8")), { global: { f8: "herdr-voice.toggle" }, terminal: { "ctrl-c": "terminal" } });
  assert.deepEqual(JSON.parse(withBinding("{}", "f8")), { global: { f8: "herdr-voice.toggle" } });
  assert.deepEqual(JSON.parse(withBinding('{"global": {}}', "f8")), { global: { f8: "herdr-voice.toggle" } });
  assert.deepEqual(JSON.parse(withBinding("", "f8")), { global: { f8: "herdr-voice.toggle" } });
  assert.equal(keyLabel("ctrl-alt-space"), "Ctrl+Alt+Space");
  assert.equal(keyLabel("f8"), "F8");
});

test("practice: flat for 4 s means it can't hear; any sound clears it", () => {
  let t = 0;
  const w = new FlatWatch(() => t);
  assert.equal(w.level([0, 0, 0, 0, 0, 0, 0, 0]), false);
  t = FLAT_MS;
  assert.equal(w.level([0, 0, 0, 0, 0, 0, 0, 0.01]), true);
  const heard = new FlatWatch(() => t);
  heard.level([0.5]);
  t += FLAT_MS * 2;
  assert.equal(heard.level([0]), false);
});

test("placement on a built-in layout: a copy, then the edit; a switch that never comes changes nothing", async () => {
  const runs: [string, unknown][] = [];
  let shown = "main";
  const herdr = (switches: boolean) => ({
    run: (cmd: string, args: unknown) => {
      runs.push([cmd, args]);
      if (cmd === "layout.clone" && switches) shown = (args as { as: string }).as;
    },
    layout: () => layout,
    shared: (k: string) => (k === "layout" ? shown : undefined),
    sleep: async () => {},
  });
  assert.equal(await placeMic(herdr(true)), "main-herdr-voice");
  const set = runs.find(([c]) => c === "layout.set")![1] as { layout: { title: string } };
  assert.equal(set.layout.title, "Herdr + mic");
  assert.equal(micIn(set.layout), "shown");

  runs.length = 0;
  shown = "main";
  await assert.rejects(placeMic(herdr(false), { waitMs: 200 }), /did not switch/);
  assert.ok(!runs.some(([c]) => c === "layout.set"), "the built-in layout is never edited");

  runs.length = 0;
  shown = "main";
  assert.equal(await placeMic(herdr(true), { hidden: true }), "main-herdr-voice");
  const hidden = runs.find(([c]) => c === "layout.set")![1] as { layout: { title: string } };
  assert.deepEqual([hidden.layout.title, micIn(hidden.layout)], ["Herdr + key", "hidden"]);
  assert.ok(isCopy("main-key") && isCopy("main-mic") && !isCopy("mine-mic"));

  // Setup again on our "Herdr + mic" copy, choosing Skip: the copy is edited in place and retitled.
  runs.length = 0;
  shown = "main-mic";
  assert.equal(await placeMic(herdr(true), { hidden: true }), "main-mic");
  assert.deepEqual(runs.map(([c]) => c), ["layout.set"]);
  const retitled = runs[0][1] as { layout: { title: string } };
  assert.deepEqual([retitled.layout.title, micIn(retitled.layout)], ["Herdr + key", "hidden"]);

  runs.length = 0;
  shown = "mine";
  assert.equal(await placeMic(herdr(true)), "mine");
  assert.deepEqual(runs.map(([c]) => c), ["layout.set"], "a personal layout is edited in place");
});

test("a larger model is the next one up of the same kind", () => {
  const models = [
    { id: "tiny", size_bytes: 75, english_only: false },
    { id: "base", size_bytes: 142, english_only: false, selected: true },
    { id: "base.en", size_bytes: 142, english_only: true },
    { id: "medium", size_bytes: 1534, english_only: false },
    { id: "medium.en", size_bytes: 1534, english_only: true },
    { id: "large-v3-turbo", size_bytes: 1625, english_only: false },
    { id: "small", size_bytes: 466, english_only: false },
    { id: "small.en", size_bytes: 466, english_only: true },
    { id: "silero", size_bytes: 1, english_only: false, companion: true },
  ];
  assert.equal(largerModel(models, "base").id, "small");
  assert.equal(largerModel(models, "base.en").id, "small.en");
  assert.equal(largerModel(models, "small").id, "medium");
  assert.equal(largerModel(models, "medium").id, "large-v3-turbo");
  assert.equal(largerModel(models, "large-v3-turbo"), null);
  assert.equal(largerModel(models, "small.en").id, "medium.en");
  assert.equal(largerModel(models, "medium.en"), null, "turbo is not English-only");
  assert.equal(largerModel(models, "nope"), null);
  assert.equal(largerModel(null, "base"), null);
});

test("the microphone list shows each device's live level, and which hear something", () => {
  const devices = [
    { name: "Built-in Microphone", default: true },
    { name: "USB Headset", default: false },
    { name: "Gone", default: false },
  ];
  const quiet = [0, 0, 0, 0, 0, 0, 0, 0.01];
  const loud = [0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6];
  const rows = deviceRows(devices, {
    devices: [
      { name: "Built-in Microphone", levels: quiet },
      { name: "USB Headset", levels: loud },
      { name: "Gone", levels: [0, 0, 0, 0, 0, 0, 0, 0], detail: "not found" },
    ],
    ended: false,
  });
  assert.deepEqual(
    rows.map((r: { id: string; label: string; heard: boolean; detail: string | null }) => [r.id, r.label, r.heard, r.detail]),
    [
      ["system", "System default (Built-in Microphone)", false, null],
      ["Built-in Microphone", "Built-in Microphone", false, null],
      ["USB Headset", "USB Headset", true, null],
      ["Gone", "Gone", false, "not found"],
    ],
  );
  assert.deepEqual(rows[2].levels, loud);
  assert.equal(rows[3].levels, null);
  // Before the first levels arrive, and without a default device.
  const before = deviceRows([{ name: "USB Headset", default: false }], null);
  assert.deepEqual(before.map((r: { label: string; levels: unknown }) => [r.label, r.levels]), [["System default", null], ["USB Headset", null]]);
});

test("skipping setup while the microphones are listed means no device test ever starts", () => {
  // "We can't hear you" is shown; the cancelled practice has not come back yet, so no test runs.
  const p = { phase: "running", flat: true, test: null, testEnded: false, highlight: 1, offer: null };
  assert.equal(mayTestDevices(p), true);
  endPractice(p, "skipped");
  assert.equal(p.phase, "skipped");
  assert.equal(p.flat, false);
  assert.equal(p.highlight, -1);
  // The practice's end arrives afterwards: the test must not start, and late levels are ignored.
  assert.equal(mayTestDevices(p), false);
  assert.equal(acceptDevices(p, { devices: [{ name: "USB Headset", levels: [1, 1, 1, 1, 1, 1, 1, 1] }], ended: false }), false);
  assert.equal(p.test, null);
  // Done (not skipped) ends it the same way.
  const q = { phase: "idle", flat: true, test: { devices: [], ended: false }, testEnded: false, highlight: 0, offer: null };
  endPractice(q, "done");
  assert.equal(mayTestDevices(q), false);
  assert.equal(q.test, null);
});

test("device levels are taken while the list is shown, and the test's end is noted", () => {
  const p = { phase: "idle", flat: true, test: null, testEnded: false, highlight: -1, offer: null, testId: "t-2" };
  const live = { test_id: "t-2", devices: [{ name: "USB Headset", levels: [0, 0, 0, 0, 0.6, 0.6, 0.6, 0.6] }], ended: false };
  assert.equal(acceptDevices(p, live), true);
  assert.equal(p.test, live);
  assert.equal(acceptDevices(p, { ...live, ended: true }), true);
  assert.equal(p.testEnded, true);
});

test("events of another device test (one this one replaced) are ignored", () => {
  const p = { phase: "idle", flat: true, test: null, testEnded: false, highlight: -1, offer: null, testId: "t-2" };
  // The replaced test's last event comes after the new test has started: it must not stop the new one.
  assert.equal(acceptDevices(p, { test_id: "t-1", devices: [], ended: true }), false);
  assert.equal(p.testEnded, false);
  assert.equal(p.test, null);
  // Before `devices.monitor` has answered, no test is ours yet.
  const q = { phase: "idle", flat: true, test: null, testEnded: false, highlight: -1, offer: null, testId: null };
  assert.equal(acceptDevices(q, { test_id: "t-3", devices: [], ended: false }), false);
});

test("after the 60 s test the bars show as stopped, not as live", () => {
  const devices = [{ name: "USB Headset", default: true }];
  const rows = deviceRows(devices, { devices: [{ name: "USB Headset", levels: [0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6] }], ended: true });
  for (const r of rows) {
    assert.equal(r.stopped, true);
    assert.equal(r.heard, false);
    assert.deepEqual(r.levels, [0, 0, 0, 0, 0, 0, 0, 0]);
  }
  const live = deviceRows(devices, { devices: [{ name: "USB Headset", levels: [0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6] }], ended: false });
  assert.equal(live[1].stopped, false);
  assert.equal(live[1].heard, true);
});

test("a failed model download says what to do from its cause, never an HTTP code", () => {
  const refused = downloadFailure("the download failed: the server answered HTTP 404");
  assert.equal(refused.cause, "refused");
  assert.equal(refused.advice, "The download server refused it. Try again later or pick another model.");
  assert.equal(downloadFailure("the download failed: the server answered HTTP 503").cause, "refused");
  assert.equal(downloadFailure("the download does not match its SHA-256 checksum, so it was deleted").cause, "refused");
  // A proxy that cannot be used is a problem with the connection.
  assert.equal(downloadFailure("cannot use the proxy that HTTPS_PROXY names").cause, "network");
  const network = downloadFailure("the download failed: io: connection refused (os error 111)");
  assert.equal(network.cause, "network");
  assert.equal(network.advice, "Check your connection and retry.");
  assert.equal(downloadFailure(null).cause, "network");
  for (const f of [refused, network]) assert.doesNotMatch(f.advice, /HTTP|\d{3}/);
});

test("keys: the popup moves the toggle to a free key, never onto one in use", () => {
  const bindings = [
    { section: "global", keys: "ctrl-space", action: "herdr-voice.toggle" },
    { section: "global", keys: "f8", action: "tab.new" },
  ];
  assert.deepEqual(keyChoices(bindings), { current: "ctrl-space", free: ["ctrl-alt-space", "alt-shift-space"], blocked: null });
  assert.deepEqual(keyChoices([]), { current: null, free: ["ctrl-space", "ctrl-alt-space", "alt-shift-space", "f8"], blocked: null });
  // The same key spelled another way is in use too.
  assert.deepEqual(keyChoices([{ section: "global", keys: "Alt-Ctrl-Space", action: "tab.new" }]).free, ["ctrl-space", "alt-shift-space", "f8"]);
  // A toggle the popup cannot move: no list, but why.
  const outside = keyChoices([{ section: "terminal", keys: "ctrl-space", action: "herdr-voice.toggle" }]);
  assert.equal(outside.blocked, "The toggle is bound outside the global section of keys.json; change it there.");
  const twice = keyChoices([
    { section: "global", keys: "ctrl-space", action: "herdr-voice.toggle" },
    { section: "global", keys: "f9", action: "herdr-voice.toggle" },
  ]);
  assert.equal(twice.blocked, "keys.json binds the toggle to more than one key; change it there.");
  // The toggle's entry is renamed in place: the old key goes back to the terminal, the person's formatting stays.
  const file = '{\n  "global": {\n    "ctrl-t": "tab.new",\n    "ctrl-space": "herdr-voice.toggle"\n  }\n}\n';
  const moved = withToggleKey(file, "ctrl-alt-space");
  assert.equal(moved, file.replace('"ctrl-space"', '"ctrl-alt-space"'));
  assert.deepEqual(JSON.parse(moved), { global: { "ctrl-t": "tab.new", "ctrl-alt-space": "herdr-voice.toggle" } });
  // Not bound yet: added as setup adds it.
  assert.deepEqual(JSON.parse(withToggleKey('{"global": {"ctrl-t": "tab.new"}}', "f8")), { global: { "ctrl-t": "tab.new", f8: "herdr-voice.toggle" } });
  // Already there: unchanged.
  assert.equal(withToggleKey('{"global": {"f8": "herdr-voice.toggle"}}', "f8"), '{"global": {"f8": "herdr-voice.toggle"}}');
  // A key in use is never replaced, even one herdr did not load, nor one spelled another way.
  const kind = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return (e as { kind?: string }).kind;
    }
    return "no error";
  };
  assert.equal(kind(() => withToggleKey('{"global": {"ctrl-space": "herdr-voice.toggle", "f8": "tab.new"}}', "f8")), "in_use");
  assert.equal(kind(() => withToggleKey('{"global": {"ctrl-space": "herdr-voice.toggle", "alt-ctrl-space": "tab.new"}}', "ctrl-alt-space")), "in_use");
  assert.equal(kind(() => withBinding('{"global": {"Ctrl-Space": "tab.new"}}', "ctrl-space")), "in_use");
  // Bound in another section, or twice: the file is left to the person, with the right reason.
  assert.equal(kind(() => withToggleKey('{"terminal": {"ctrl-space": "herdr-voice.toggle"}}', "f8")), "outside_global");
  assert.equal(kind(() => withToggleKey('{"global": {"ctrl-space": "herdr-voice.toggle", "f9": "herdr-voice.toggle"}}', "f8")), "twice");
  assert.equal(kind(() => withToggleKey('{"global": {', "f8")), "invalid_json");
  // What the person reads: plain words, never JSON.parse's or herdr's own text.
  assert.equal(keyErrorText(new KeyError("in_use", "f8")), "F8 is already in use; pick another key.");
  assert.equal(keyErrorText(new KeyError("invalid_json")), "keys.json isn't valid JSON; fix it first.");
  assert.equal(keyErrorText(new KeyError("changed")), "keys.json changed meanwhile; try again.");
  assert.equal(keyErrorText(new SyntaxError("Expected property name or '}' in JSON at position 3")), "Couldn't change keys.json.");
});

test("keys: writing keys.json only when it did not change meanwhile", async () => {
  const writes: [string, string, string][] = [];
  const io = {
    appHome: () => "/home",
    readTextFile: async () => '{"global": {"ctrl-space": "herdr-voice.toggle"}}',
    writeTextFile: async (file: string, text: string, expected: string) => void writes.push([file, text, expected]),
  };
  await writeToggleKey(io, "f8");
  assert.deepEqual(writes, [["/home/keys.json", '{"global": {"f8": "herdr-voice.toggle"}}', '{"global": {"ctrl-space": "herdr-voice.toggle"}}']]);
});

test("keys: another edit got in first: computed again from the new file once, then 'changed'", async () => {
  let file = '{"global": {"ctrl-space": "herdr-voice.toggle"}}';
  let refusals = 1;
  const io = {
    appHome: () => "/home",
    readTextFile: async () => file,
    writeTextFile: async (_f: string, text: string, expected: string) => {
      if (refusals-- > 0) {
        // Someone else's edit lands first; the stale write is refused.
        file = `{"global": {"ctrl-space": "herdr-voice.toggle", "ctrl-t": "tab.new"${refusals > 0 ? `, "ctrl-${refusals}": "tab.new"` : ""}}}`;
        throw new Error("the file changed since it was read");
      }
      assert.equal(expected, file);
      file = text;
    },
  };
  await writeToggleKey(io, "f8");
  assert.deepEqual(JSON.parse(file), { global: { f8: "herdr-voice.toggle", "ctrl-t": "tab.new" } });
  // Each refusal comes with another edit of someone else's.
  refusals = 5;
  await assert.rejects(writeToggleKey(io, "f9"), (e: { kind?: string }) => e.kind === "changed");
});

test("keys: spellings herdr reads as one key are one key (gpui's Keystroke::parse)", () => {
  assert.equal(normalKey("ctrl-alt-space"), normalKey("alt-ctrl-space"));
  assert.equal(normalKey("Ctrl-Space"), "ctrl-space");
  assert.equal(normalKey("super-a"), normalKey("cmd-a"));
  assert.equal(normalKey("win-a"), normalKey("cmd-a"));
  assert.equal(normalKey("secondary-a"), "ctrl-a");
  assert.equal(normalKey("ctrl-A"), "ctrl-shift-a");
  assert.equal(normalKey("ctrl--"), "ctrl--");
  assert.equal(normalKey("ctrl-b  c"), "ctrl-b c");
  assert.notEqual(normalKey("ctrl-space"), normalKey("ctrl-shift-space"));
});

test("popup footer: the message and the lock note both show, and the record lists only those lines", () => {
  const msg = { level: "info", text: "Copied to clipboard" };
  assert.deepEqual(footerLines({ active: true, config: true, message: msg }), [msg, { level: "info", text: "Settings apply once the dictation ends" }]);
  assert.deepEqual(footerLines({ active: false, config: true, message: msg }), [msg]);
  assert.deepEqual(footerLines({ active: true, config: false, message: null }), []);
  assert.deepEqual(footerLines({ active: false, config: true, message: null }), []);
});

