// One-click Earful install (spec "One-click Earful install", design 10, ADR 0016): the release named in the mod's
// earful.lock.json, downloaded with curl, checked with sha256sum, unpacked into
// `$XDG_DATA_HOME/earful/bin/<version>/`, confirmed with `earful version --json`, and only then made current by
// pointing the `bin/current` link at it. No root, no PATH change, and a copy the mod did not install (on PATH) is
// never touched. Every program runs through `exec` with an argument list, never a shell.
//
// `exec` comes in as an argument, so Node tests it with a fake (tests/unit/install.test.ts).
import { compareVersions, protocolFit } from "./earful.js";
import { testRelease } from "./journey.js";

/** Where Earful's releases are downloaded from (scripts/lib/release.ts). */
export const RELEASES = "https://github.com/dafrick/herdr-voice/releases/download/";

/** The largest download the installer takes, in bytes: several times a release's tarball (about 30 MB). */
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

/**
 * The URL of Earful `version`'s tarball for platform `key` (scripts/lib/release.ts: `assetUrl`, `earfulTarball`).
 * The lock must name exactly this: an exact match leaves no room for dot segments, another host or another file.
 */
export function releaseUrl(version, key) {
  return `${RELEASES}earful-v${version}/earful-${version}-${key}.tar.gz`;
}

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

/** How `earful version --json` begins its message for an engine that cannot run here. */
const UNAVAILABLE = "Earful's speech engine cannot run on this system: ";

/**
 * Whether `earful version --json`'s message says the system would not run the engine: a noexec folder, or a file
 * that lost its execute permission, which a reinstall fixes.
 */
function lostExecute(message) {
  return typeof message === "string" && /noexec/.test(message);
}

/**
 * What this system lacks for Earful's speech engine, in one plain line, from `earful version --json`'s message for
 * `worker_unavailable` or `no_proc` (the worker's refusal, a signal, a mount): the known cases in plain words, and
 * any other in Earful's own words, without their lead; null when there is none.
 */
export function whatIsMissing(message) {
  const line = typeof message === "string" ? message.replace(/\s+/g, " ").trim() : "";
  if (!line) return null;
  if (/SIGILL|instruction this CPU/.test(line)) return "This computer's processor lacks instructions Earful's speech engine was built for.";
  // Earful cannot tell a noexec folder from a file that lost its execute permission, so both are said.
  if (lostExecute(line)) return "This system won't run Earful's speech engine: its folder may be on a noexec mount, or the file has lost its execute permission.";
  if (/\/proc is not mounted/.test(line)) return "/proc is not mounted, so Earful can't check its speech engine.";
  // No seccomp at all (the worker's own refusal, or no such system call), or one that refused the filter.
  if (/refusing to run: no seccomp|system call filter: .*(os error 38|Function not implemented)/.test(line)) {
    return "The kernel has no seccomp, which Earful needs to keep its speech engine in a sandbox.";
  }
  if (/cannot install its system call filter/.test(line)) return "The kernel refused the system call filter Earful uses to keep its speech engine in a sandbox.";
  if (/cannot apply Landlock/.test(line)) return "The kernel's Landlock refused a rule Earful needs to protect your files.";
  const own = line.startsWith(UNAVAILABLE) ? line.slice(UNAVAILABLE.length) : line;
  const sentence = own[0].toUpperCase() + own.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * The lock file's content, checked: `{version, protocol, assets: {"linux-x86_64": {url, sha256}, ...}}`. Each URL
 * must be exactly that release's tarball for its platform on Earful's GitHub releases (`releaseUrl`).
 */
export function parseLock(text) {
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    throw new InstallError("lock", "The mod's earful.lock.json is broken");
  }
  const semver = (v) => typeof v === "string" && v === v.trim() && compareVersions(v, v) === 0 && !v.includes("+");
  if (!semver(lock?.version) || !semver(lock?.protocol) || typeof lock.assets !== "object" || lock.assets === null) {
    throw new InstallError("lock", "The mod's earful.lock.json is broken");
  }
  for (const [key, asset] of Object.entries(lock.assets)) {
    const okUrl = typeof asset?.url === "string" && (asset.url === releaseUrl(lock.version, key) || testRelease(asset.url));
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
 * Problems with an archive's listing (`tar -tvzf`): only regular files and folders, with relative paths that stay
 * inside the archive, are unpacked. Returns the first problem, or null.
 */
export function archiveProblem(listing) {
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    const type = line[0];
    if (type !== "-" && type !== "d") return `the archive holds a link or special file: ${line.trim()}`;
    // The name is the last field (tar prints no "->" for files and folders).
    const name = line.trim().split(/\s+/).slice(5).join(" ");
    if (!name || name.startsWith("/") || name.split("/").includes("..")) return `the archive holds an unsafe path: ${name}`;
  }
  return null;
}

/**
 * Installs the locked release into `dataHome`/earful/bin. `step(name)` reports progress: `download`, `verify`,
 * `unpack`, `check`, `done`. Resolves `{bin, version}`; rejects with an `InstallError`.
 *
 * Everything happens in a new folder of its own (`bin/.install-XXXXXX`, from `mktemp -d`), so a crashed run's
 * leftovers are never reused and two installs at once cannot meet. The checked release then moves to
 * `bin/<version>/` (if another install got there first with the same files, that copy is used), and `bin/current`
 * is switched to it with one rename. Only after that is a broken folder that stood in the way deleted. A failure
 * before the switch leaves the installed Earful as it was.
 */
export async function installEarful({ exec, lock, dataHome, step = () => {} }) {
  const machine = (await run(exec, "uname", ["-m"], "platform", "Couldn't tell this computer's platform")).stdout;
  const key = platformKey(machine);
  const asset = key && lock.assets[key];
  if (!asset) throw new InstallError("platform", `No Earful release for ${String(machine).trim() || "this platform"}`);
  const binDir = `${dataHome}/earful/bin`;
  await run(exec, "mkdir", ["-p", binDir], "download", "Couldn't create Earful's folder");
  const work = (await run(exec, "mktemp", ["-d", `${binDir}/.install-XXXXXX`], "download", "Couldn't create Earful's folder")).stdout.trim();
  if (!work.startsWith(`${binDir}/.install-`)) throw new InstallError("download", "Couldn't create Earful's folder", work);
  const tmp = `${work}/earful.tar.gz`;
  const staging = `${work}/earful`;
  const target = `${binDir}/${lock.version}`;
  const aside = `${work}/old`;
  try {
    step("download");
    const https = !testRelease(asset.url);
    const args = ["-fsSL", "--retry", "2", "--path-as-is", "--max-filesize", String(MAX_DOWNLOAD_BYTES)];
    await run(
      exec,
      "curl",
      [...args, ...(https ? ["--proto", "=https", "--proto-redir", "=https"] : []), "-o", tmp, asset.url],
      "download",
      "The download failed",
      600_000,
    );
    step("verify");
    const sum = (await run(exec, "sha256sum", [tmp], "verify", "Couldn't check the download")).stdout.split(/\s+/)[0];
    if (sum !== asset.sha256) throw new InstallError("verify", "The download failed verification; nothing was installed");
    step("unpack");
    const listing = (await run(exec, "tar", ["-tvzf", tmp], "unpack", "Couldn't unpack Earful")).stdout;
    const problem = archiveProblem(listing);
    if (problem) throw new InstallError("unpack", "The download is not a valid Earful release; nothing was installed", problem);
    await run(exec, "mkdir", [staging], "unpack", "Couldn't unpack Earful");
    await run(exec, "tar", ["-xzf", tmp, "-C", staging, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], "unpack", "Couldn't unpack Earful");
    step("check");
    const fits = async (dir) => {
      const r = await exec(`${dir}/earful`, ["version", "--json"], { timeout: 30_000 }).catch(() => null);
      // The dynamic loader's own words when a library is missing (on NixOS, `libasound.so.2`).
      const missing = /error while loading shared libraries: ([^:\s]+)/.exec(`${r?.stderr ?? ""}`)?.[1];
      if (missing) {
        // On NixOS no package puts the library where the release looks: Earful comes from Nix there (README).
        const nixos = (await exec("test", ["-e", "/etc/NIXOS"], { timeout: 5_000 }).catch(() => null))?.code === 0;
        const alsa = missing.startsWith("libasound");
        const advice = nixos
          ? `On NixOS, install Earful with Nix: ${nixInstall(lock.version)} (it builds from source, a few minutes), then run setup again.`
          : alsa
            ? "Install your distribution's ALSA library (alsa-lib, libasound2)."
            : "Install the package that provides it.";
        throw new InstallError("check", `Earful needs ${missing}. ${advice}`);
      }
      let v = {};
      try {
        v = JSON.parse(r?.stdout ?? "");
      } catch {
        v = {};
      }
      // A worker build missing, changed, unlisted or of another version (isolate-speech-engine design 5, 10a).
      if (v?.error?.code === "broken_install") {
        throw new InstallError("check", "The downloaded Earful is broken, so nothing was installed. Run setup again to reinstall it.", `${v.error.message ?? ""}`);
      }
      // The listed engine refuses to run here (seccomp, Landlock, the CPU), or /proc is missing: not the download.
      if (v?.error?.code === "worker_unavailable" || v?.error?.code === "no_proc") {
        // A file that lost its execute permission is one reinstalling fixes: no "won't help" then (#254 review).
        const advice = lostExecute(v.error.message) ? "" : " Reinstalling won't help.";
        const e = new InstallError("check", `Earful's speech engine can't run on this system, so nothing was installed.${advice}`, `${v.error.message ?? ""}`);
        // What is missing, which setup shows under the message (#254 review).
        e.missing = whatIsMissing(e.detail);
        throw e;
      }
      return r?.code === 0 && v.version === lock.version && protocolFit(v.protocol, lock.protocol) === "ok";
    };
    if (!(await fits(staging))) throw new InstallError("check", "The installed Earful is not the expected release");
    // Into place. `mv -T` refuses a folder that is there already: the same release from another run (the same
    // files as this checked copy: used as it is), or something else (moved aside, deleted after the switch). Two
    // runs that meet here both end with the release in place, whichever moves first.
    const same = async () => (await exec("diff", ["-r", staging, target], { timeout: 60_000 }).catch(() => ({ code: 2 }))).code === 0;
    for (let attempt = 0; ; attempt++) {
      if ((await exec("mv", ["-T", staging, target], { timeout: 30_000 }).catch(() => ({ code: 1 }))).code === 0) break;
      if (await same()) break;
      if (attempt >= 2) throw new InstallError("unpack", "Couldn't install Earful", `${target} is in the way`);
      // Moving it aside may fail because another run moved it first; then this run tries again.
      await exec("mv", ["-T", target, `${aside}-${attempt}`], { timeout: 30_000 }).catch(() => {});
    }
    // The switch: a new link, renamed over `current` in one step.
    await run(exec, "ln", ["-s", lock.version, `${work}/current`], "unpack", "Couldn't install Earful");
    await run(exec, "mv", ["-T", `${work}/current`, `${binDir}/current`], "unpack", "Couldn't install Earful");
    step("done");
    return { bin: `${binDir}/current/earful`, version: lock.version };
  } finally {
    await exec("rm", ["-rf", work], { timeout: 60_000 }).catch(() => {});
  }
}

/**
 * Installs the locked release as `installEarful` does; then, when it replaces an Earful in use (`found` from
 * `resolveEarful`: the copy in Earful's data folder that is out of date, or one whose protocol does not fit), asks
 * the service that may still run from it to stop once its dictations end, so the next connection starts the new
 * one. It stops it with the Earful that was found: for the data-folder copy that is `bin/current`, now the new
 * release, whose CLI still stops older services. A failed install stops nothing; a failed stop does not fail the
 * update, as the new release is current. Resolves `{bin, version, stop}`, `stop` being `stopped`, `stopping` (a
 * dictation still runs on the old service), `failed`, or null (nothing to stop).
 */
export async function updateEarful({ exec, lock, dataHome, found, step = () => {} }) {
  const installed = await installEarful({ exec, lock, dataHome, step });
  const old = found?.ok ? found.bin : found?.need === "update" ? found.found?.bin : null;
  return { ...installed, stop: old ? await stopService(exec, old) : null };
}

/**
 * `earful service stop --json` with `bin`: `stopped`, `stopping` (once its dictations end) or `failed`. An update
 * stops the old service with it, and the settings the service whose `backend` changed (add-backend-setting design 4).
 */
export async function stopService(exec, bin) {
  try {
    const r = await exec(bin, ["service", "stop", "--json"], { timeout: 10_000 });
    const out = r.code === 0 ? JSON.parse(r.stdout) : null;
    if (out?.running === false) return "stopped";
    if (out?.running === true && out.stopping === true) return "stopping";
  } catch {
    // Timed out, or not Earful's answer: failed.
  }
  return "failed";
}

/** What setup and the settings say while an update runs: `installEarful`'s steps. */
export const UPDATE_WORDS = { download: "Downloading…", verify: "Verifying…", unpack: "Installing…", check: "Checking…", done: "Installed" };

/**
 * One update (or install) of Earful from a view, so setup and the settings show the same thing: `step` while it
 * runs, `failed` (why) when it failed, and `stop` (`updateEarful`) when it is done. `run` is busy from its first
 * line, before any wait, so a second press starts nothing (review of #58).
 */
export class EarfulUpdate {
  constructor() {
    this.step = null;
    this.failed = null;
    /** What this system lacks, when the install check said the engine can't run here (`whatIsMissing`). */
    this.missing = null;
    this.stop = null;
    /** The version the last update installed. */
    this.version = null;
  }

  get busy() {
    return this.step !== null;
  }

  /** Resolves true when the new release is current. `dataHome()` resolves the data folder; `notify()` redraws. */
  async run({ exec, lock, dataHome, found, notify = () => {} }) {
    if (this.busy || !lock) return false;
    this.step = "Starting…";
    this.failed = null;
    this.missing = null;
    notify();
    try {
      const r = await updateEarful({
        exec,
        lock,
        dataHome: await dataHome(),
        found,
        step: (s) => {
          this.step = UPDATE_WORDS[s] ?? s;
          notify();
        },
      });
      this.stop = r.stop;
      this.version = r.version;
      return true;
    } catch (e) {
      this.failed = e instanceof InstallError ? e.message : `The install failed: ${e?.message ?? e}`;
      this.missing = e instanceof InstallError ? (e.missing ?? null) : null;
      return false;
    } finally {
      this.step = null;
      notify();
    }
  }
}

/**
 * What setup's Earful row and the settings add about an update, for an Earful in use (`found.ok`): `{text,
 * action?}` or null. `service`: the version the running service reported in `hello`; `update`: an `EarfulUpdate`'s
 * state. Updating; failed (dictation keeps the old copy; Retry); done but the old service still serves (a
 * dictation, or a stop that failed); done; or an update available.
 */
export function updateOffer(found, { service = null, update = null } = {}) {
  if (!found?.ok) return null;
  if (update?.step) return { text: `Updating Earful · ${update.step}` };
  if (update?.failed) return { text: `Couldn't update Earful: ${update.failed}. Dictation keeps using Earful ${found.version}.`, action: "Retry" };
  if (update?.stop) {
    // Only the new service's hello says it serves: until then the installed version, never "ready" or the old one.
    const installed = update.version ?? found.version;
    if (service === installed) return { text: `Updated to Earful ${installed}` };
    const title = `Earful ${installed} is installed`;
    if (service && update.stop === "stopping") return { title, text: "It takes over when the current dictation ends." };
    if (service && update.stop === "failed") return { title, text: `The running Earful (${service}) didn't stop; the new one takes over when it next goes idle.` };
    return { title, text: "Connecting…" };
  }
  if (found.outdated) return { text: `Earful ${found.outdated.pinned} is available`, action: "Update Earful" };
  return null;
}

/** The version a lock file's text pins, or null; only for comparing (`parseLock` checks the whole file). */
export function lockVersion(text) {
  try {
    const version = JSON.parse(text)?.version;
    return typeof version === "string" && compareVersions(version, version) === 0 ? version : null;
  } catch {
    return null;
  }
}

/** Where the mod's lock file is, under herdr's home. */
export const lockPath = (appHome) => `${appHome}/mods/herdr-voice/earful.lock.json`;

/** The version the mod's lock file pins, read with herdr's `readTextFile`; null when there is none to read. */
export async function pinnedVersion(readTextFile, appHome) {
  try {
    return lockVersion(await readTextFile(lockPath(appHome)));
  } catch {
    return null;
  }
}

/** The command that installs Earful `version` with Nix (the way on NixOS); `install` works on old and new Nix. */
export function nixInstall(version) {
  return `nix profile install github:dafrick/herdr-voice/earful-v${version}#earful`;
}

/** Why setup installs a service of its own (owner feedback on rc.1): one or two short lines. */
export const EARFUL_WHY = "Earful, a separate local service, turns your speech into text on this machine. No audio leaves it.";

/**
 * What the setup step says about the Earful the mod found (`resolveEarful`) and the one it can install. `running`:
 * setup reached it; an Earful installed but not running (stopped, or gone while setup is open) is started again.
 * `service`: the version the running service reported in `hello`; `update`: an `EarfulUpdate` (`updateOffer`).
 * An Earful in use is done, with `note` and `action` from `updateOffer`.
 */
export function earfulStep(found, lock, { running = true, service = null, update = null } = {}) {
  if (found?.ok && !running) return { title: "Start the dictation service", action: "Start Earful", text: `Earful ${found.version} is installed but not running.` };
  if (found?.ok) {
    // Done, also when out of date: the update is beside it and holds up no later step (review of #58). The version
    // is the one the service setup reached reports (`hello`), so an old one still serving shows.
    const offer = updateOffer(found, { service, update });
    return { done: true, text: offer?.title ?? `Earful ${service ?? found.version} is ready`, note: offer?.text, action: offer?.action };
  }
  if (found?.need === "update" && found.found?.fit === "too_new") {
    return { text: `Earful ${found.found.version} is newer than herdr-voice; update the mod` };
  }
  if (found?.need === "update") {
    const want = lock ? ` ${lock.version}` : "";
    return { action: "Update Earful", text: `Earful ${found.found?.version ?? ""} is too old; herdr-voice needs Earful${want}`.replace("  ", " ") };
  }
  // The row's title is "Install the dictation service"; the text says why it is needed, then what the click does.
  const why = EARFUL_WHY;
  return {
    action: lock ? "Install" : null,
    why,
    text: `${why} ${lock ? `Downloads Earful ${lock.version} and checks it. No root needed.` : "No Earful release is pinned yet; put `earful` on your PATH."}`,
  };
}
