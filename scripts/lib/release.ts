// Names shared by the release tooling (scripts/release.ts) and the checks that read releases
// (scripts/check/earful-lock.ts): add-repo-foundation design 5, ADR 0016, ADR 0023. The mod's installer depends on
// these names, so they change only with it.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The GitHub repository releases are published to. */
export const releaseRepo = "dafrick/herdr-voice";

/** The Linux architectures Earful is released for (ADR 0023), as `uname -m` names them. */
export const earfulArches = ["x86_64", "aarch64"] as const;
export type Arch = (typeof earfulArches)[number];

/** A platform key in `earful.lock.json` (`add-voice-dictation` design 10). */
export function platformKey(arch: Arch): string {
  return `linux-${arch}`;
}

/** The release tag of a module's version, e.g. `earful-v0.1.0` (ADR 0003). */
export function releaseTag(module: string, version: string): string {
  return `${module}-v${version}`;
}

/** The Earful tarball for one architecture, e.g. `earful-0.1.0-linux-x86_64.tar.gz`. */
export function earfulTarball(version: string, arch: Arch): string {
  return `earful-${version}-${platformKey(arch)}.tar.gz`;
}

/** The folder at the top of an Earful tarball. */
export function earfulTarballDir(version: string, arch: Arch): string {
  return `earful-${version}-${platformKey(arch)}`;
}

/** The protocol schema attached to each Earful release (design 4; `compat-check` reads the same file at the tag). */
export const schemaAsset = "earful.openrpc.json";
export const schemaPath = "modules/earful/schema/earful.openrpc.json";

/** The checksums file of every release. */
export const sumsAsset = "SHA256SUMS";

/** Where a release asset is downloaded from. */
export function assetUrl(tag: string, name: string, repo = releaseRepo): string {
  return `https://github.com/${repo}/releases/download/${tag}/${name}`;
}

/** A semantic version without a leading `v`; pre-releases (`-rc.1`) allowed, build metadata not. */
export const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

/** Earful's version: `[workspace.package] version` in modules/earful/Cargo.toml (what `earful version` prints). */
export function earfulVersion(root: string): string {
  const toml = readFileSync(join(root, "modules/earful/Cargo.toml"), "utf8");
  const section = toml.split(/^\[/m).find((s) => s.startsWith("workspace.package]"));
  const m = section?.match(/^version\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("modules/earful/Cargo.toml has no [workspace.package] version");
  return m[1];
}

/** The mod's version: `version` in modules/herdr-voice/mod/mod.json. */
export function modVersion(root: string): string {
  const mod = JSON.parse(readFileSync(join(root, "modules/herdr-voice/mod/mod.json"), "utf8")) as { version?: unknown };
  if (typeof mod.version !== "string") throw new Error("modules/herdr-voice/mod/mod.json has no \"version\"");
  return mod.version;
}

/** A release's notes: the text under `## <version>` in a change log, up to the next `## ` heading, trimmed. The
 * heading must be exactly the version. Null when there is no such section or it is empty. */
export function changelogSection(text: string, version: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === `## ${version}`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  const body = lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
  return body === "" ? null : body;
}

/** What keeps a change log from being the notes of `version`: no `## <version>` section (saying to rename
 * `## Unreleased` when there is one), or a placeholder such as `<tested version>` left in the section's prose. Code
 * (fenced blocks and inline spans) may hold placeholders such as `<arch>`, and `<https://…>` links are fine. With
 * `publishing`, a remaining `## Unreleased` section is a problem too: its changes would be left out. */
export function releaseNotesProblems(text: string, version: string, publishing = false): string[] {
  const unreleased = text.split("\n").some((l) => l.trimEnd() === "## Unreleased");
  const section = changelogSection(text, version);
  const problems: string[] = [];
  if (section === null) {
    problems.push(`has no "## ${version}" section (the release notes of version ${version})${unreleased ? `; rename "## Unreleased" to "## ${version}"` : ""}`);
  } else {
    const prose = section.replace(/^```[^\n]*\n[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
    for (const m of new Set(prose.match(/<(?![a-z]+:\/\/)[^<>\n]+>/g) ?? [])) problems.push(`"## ${version}" still has the placeholder ${m}; fill it in`);
    if (publishing && unreleased) problems.push(`still has a "## Unreleased" section; merge it into "## ${version}"`);
  }
  return problems;
}

/** Parses SHA256SUMS (`<64 hex>  <name>` per line) into name → checksum. */
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = line.match(/^([0-9a-f]{64}) [ *](.+)$/);
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

/** Writes SHA256SUMS text for name → checksum, sorted by name, in the format `sha256sum -c` reads. */
export function formatSums(sums: Map<string, string>): string {
  return [...sums].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, sum]) => `${sum}  ${name}\n`).join("");
}

/** The mod release's installer: its asset name and its template (add-curl-installer design 1). */
export const installerAsset = "install.sh";
export const installerTemplate = "modules/herdr-voice/install.sh";

/** The placeholders of the installer's template, each on exactly one line. */
export const installerPlaceholders = { version: "@VERSION@", earfulVersion: "@EARFUL_VERSION@" } as const;

/** What keeps `template` from being the installer's template: a placeholder missing or on more than one line. */
export function installerTemplateProblems(template: string): string[] {
  const problems: string[] = [];
  for (const p of Object.values(installerPlaceholders)) {
    const lines = template.split("\n").filter((l) => l.includes(p)).length;
    if (lines !== 1) problems.push(`${p} must be on exactly one line, not ${lines}`);
  }
  return problems;
}

/** The installer a release publishes: the template with the mod's version and its Earful's written in. */
export function renderInstaller(template: string, version: string, earfulVersion: string): string {
  const problems = installerTemplateProblems(template);
  if (problems.length) throw new Error(`${installerTemplate}: ${problems.join("; ")}`);
  for (const v of [version, earfulVersion]) if (!semver.test(v)) throw new Error(`${v} is not a version`);
  return template.replace(installerPlaceholders.version, version).replace(installerPlaceholders.earfulVersion, earfulVersion);
}

/** The Earful version the mod pins: `version` in modules/herdr-voice/mod/earful.lock.json. */
export function lockedEarfulVersion(root: string): string {
  const lock = JSON.parse(readFileSync(join(root, "modules/herdr-voice/mod/earful.lock.json"), "utf8")) as { version?: unknown };
  if (typeof lock.version !== "string") throw new Error("modules/herdr-voice/mod/earful.lock.json has no \"version\"");
  return lock.version;
}
