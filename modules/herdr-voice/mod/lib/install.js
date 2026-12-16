// One-click Earful install (spec "One-click Earful install", design 10, ADR 0016): the release named in the mod's
// earful.lock.json, downloaded with curl, checked with sha256sum, unpacked into
// `$XDG_DATA_HOME/earful/bin/<version>/`, confirmed with `earful version --json`, and only then made current by
// pointing the `bin/current` link at it. No root, no PATH change, and a copy the mod did not install (on PATH) is
// never touched. Every program runs through `exec` with an argument list, never a shell.
//
// `exec` comes in as an argument, so Node tests it with a fake (tests/unit/install.test.ts).
import { protocolFit } from "./earful.js";

/** Where Earful's releases are downloaded from (scripts/lib/release.ts). */
export const RELEASES = "https://github.com/dafrick/herdr-voice/releases/download/";

/** Why an install stopped, for the person. */
export class InstallError extends Error {
  constructor(kind, message, detail) {
    super(message);
    this.name = "InstallError";
    /** `lock`, `platform`, `download`, `verify`, `unpack`, `check`. */
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * The lock file's content, checked: `{version, protocol, assets: {"linux-x86_64": {url, sha256}, ...}}`. URLs must
 * be Earful's GitHub releases; `loopback` also allows `http://127.0.0.1:<port>/`, the journeys' fixture server.
 */
export function parseLock(text, { loopback = false } = {}) {
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    throw new InstallError("lock", "The mod's earful.lock.json is broken");
  }
  const semver = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
  if (!semver.test(lock?.version ?? "") || !semver.test(lock?.protocol ?? "") || typeof lock.assets !== "object") {
    throw new InstallError("lock", "The mod's earful.lock.json is broken");
  }
  for (const [key, asset] of Object.entries(lock.assets)) {
    const okUrl = typeof asset?.url === "string" && (asset.url.startsWith(RELEASES) || (loopback && /^http:\/\/127\.0\.0\.1:\d+\//.test(asset.url)));
    if (!okUrl || !/^[0-9a-f]{64}$/.test(asset?.sha256 ?? "")) {
      throw new InstallError("lock", `The mod's earful.lock.json has a bad entry for ${key}`);
    }
  }
  return lock;
}

/** The lock's platform key for `uname -m`: `linux-x86_64`, `linux-aarch64`. */
export function platformKey(machine) {
  const arch = { x86_64: "x86_64", amd64: "x86_64", aarch64: "aarch64", arm64: "aarch64" }[String(machine).trim()];
  return arch ? `linux-${arch}` : null;
}

async function run(exec, cmd, args, kind, message, timeout = 60_000) {
  let r;
  try {
    r = await exec(cmd, args, { timeout });
  } catch (e) {
    throw new InstallError(kind, message, `${cmd}: ${e?.message ?? e}`);
  }
  if (r.code !== 0) throw new InstallError(kind, message, `${cmd}: ${(r.stderr || r.stdout).trim()}`);
  return r;
}

/**
 * Installs the locked release into `dataHome`/earful/bin. `step(name)` reports progress: `download`, `verify`,
 * `unpack`, `check`, `done`. Resolves `{bin, version}`; rejects with an `InstallError`, leaving nothing behind but
 * what was there before.
 */
export async function installEarful({ exec, lock, dataHome, step = () => {} }) {
  const machine = (await run(exec, "uname", ["-m"], "platform", "Couldn't tell this computer's platform")).stdout;
  const key = platformKey(machine);
  const asset = key && lock.assets[key];
  if (!asset) throw new InstallError("platform", `No Earful release for ${String(machine).trim() || "this platform"}`);
  const binDir = `${dataHome}/earful/bin`;
  const tmp = `${binDir}/.download-${lock.version}.tar.gz`;
  const staging = `${binDir}/.unpack-${lock.version}`;
  const target = `${binDir}/${lock.version}`;
  const clean = async () => {
    await exec("rm", ["-rf", tmp, staging], { timeout: 30_000 }).catch(() => {});
  };
  await run(exec, "mkdir", ["-p", binDir], "download", "Couldn't create Earful's folder");
  try {
    step("download");
    const https = asset.url.startsWith("https://");
    await run(
      exec,
      "curl",
      ["-fsSL", "--retry", "2", ...(https ? ["--proto", "=https", "--proto-redir", "=https"] : []), "-o", tmp, asset.url],
      "download",
      "The download failed",
      600_000,
    );
    step("verify");
    const sum = (await run(exec, "sha256sum", [tmp], "verify", "Couldn't check the download")).stdout.split(/\s+/)[0];
    if (sum !== asset.sha256) throw new InstallError("verify", "The download failed verification; nothing was installed");
    step("unpack");
    await run(exec, "mkdir", ["-p", staging], "unpack", "Couldn't unpack Earful");
    await run(exec, "tar", ["-xzf", tmp, "-C", staging, "--strip-components=1", "--no-same-owner"], "unpack", "Couldn't unpack Earful");
    step("check");
    const r = await run(exec, `${staging}/earful`, ["version", "--json"], "check", "The installed Earful does not run");
    let v;
    try {
      v = JSON.parse(r.stdout);
    } catch {
      v = {};
    }
    if (v.version !== lock.version || protocolFit(v.protocol, lock.protocol) !== "ok") {
      throw new InstallError("check", "The installed Earful is not the expected release", `${v.version} / ${v.protocol}`);
    }
    // Into place, then the link: a running service keeps the files it started from.
    await run(exec, "rm", ["-rf", target], "unpack", "Couldn't install Earful");
    await run(exec, "mv", ["-T", staging, target], "unpack", "Couldn't install Earful");
    await run(exec, "ln", ["-sfn", lock.version, `${binDir}/.current-new`], "unpack", "Couldn't install Earful");
    await run(exec, "mv", ["-T", `${binDir}/.current-new`, `${binDir}/current`], "unpack", "Couldn't install Earful");
    step("done");
    return { bin: `${binDir}/current/earful`, version: lock.version };
  } finally {
    await clean();
  }
}

/** What the setup step says about the Earful the mod found (`resolveEarful`) and the one it can install. */
export function earfulStep(found, lock) {
  if (found?.ok) return { done: true, text: `Earful ${found.version} is ready` };
  if (found?.need === "update" && found.found?.fit === "too_new") {
    return { text: `Earful ${found.found.version} is newer than herdr-voice; update the mod` };
  }
  if (found?.need === "update") {
    const want = lock ? ` ${lock.version}` : "";
    return { action: "Update Earful", text: `Earful ${found.found?.version ?? ""} is too old; herdr-voice needs Earful${want}`.replace("  ", " ") };
  }
  return { action: lock ? "Install" : null, text: lock ? `Install the dictation service (Earful ${lock.version})` : "Install the dictation service: no Earful release is pinned yet; put `earful` on your PATH" };
}
