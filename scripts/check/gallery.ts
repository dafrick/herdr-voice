// The herdr.dev/mods gallery folder (add-mod-gallery): `gallery/herdr-voice/` holds exactly a published release of
// the mod, since the gallery installs from the default branch, not from releases. RECIPE.md and preview.png sit at
// its top (the card's title, blurb and picture), with the mod's `keys.json`, which herdr.dev/mods and herdr-app's
// installers read there and merge into the person's keys; the rest of the release zip, the licence too, is
// `mods/herdr-voice/`.
//
// `just gallery-verify` (CI, when the folder changes) downloads the release its `mods/herdr-voice/mod.json` names
// and fails when that release is not published, its zip is not the one SHA256SUMS names, or the folder differs from
// it. `just gallery-release-verify` (every night on main, harden-release-checks design 2) also verifies the zip's
// build attestation with `gh attestation verify`. `just gallery-gen <version>` writes the folder from a published release, after the release (CONTRIBUTING
// "Releases"). Only a 404 means a release is not published; another HTTP error or a network failure is tried
// again (`attempts` in all), then fails with that error, locally too.
//
//   node scripts/check/gallery.ts               the check
//   node scripts/check/gallery.ts --attestation the check and the zip's attestation (with gh and GH_TOKEN)
//   node scripts/check/gallery.ts write <ver>   write the folder from the published release <ver>
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fetchTimeoutMs } from "./earful-lock.ts";
import type { Fetch } from "./earful-lock.ts";
import { assetUrl, parseSums, releaseRepo, releaseTag, semver, sumsAsset } from "../lib/release.ts";
import { run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/** The gallery folder, from the repository root. */
export const galleryDir = "gallery/herdr-voice";

/** The release zip's files kept at the folder's top: the card's, and the keys an install merges into the person's. */
const cardFiles = new Set(["RECIPE.md", "preview.png", "keys.json"]);

/** Where a file of the release zip goes in the gallery folder. */
export function galleryPath(zipPath: string): string {
  return cardFiles.has(zipPath) ? zipPath : `mods/herdr-voice/${zipPath}`;
}

class GalleryFailure extends Error {
  readonly rule: string;
  constructor(rule: string, message: string) {
    super(message);
    this.rule = rule;
  }
}

/** How many times a download is tried before another HTTP error or a network failure fails the check. */
export const attempts = 3;

/** The default wait before a retry, times the try's number. */
const retryDelayMs = 2_000;

/** Options of the check and the writer: a fake `fetch` and no wait between tries, in tests. */
export interface GalleryOptions {
  fetch?: Fetch;
  retryDelayMs?: number;
  /**
   * Verifies the release zip, saved at `file`, against its build attestation from the release `tag`: null when it
   * holds, else why not. Left out, no attestation is checked.
   */
  attestation?: (file: string, tag: string) => string | null;
}

/** The workflow that builds and attests the mod's release zip; `-R` alone would accept any of the repository's. */
export const modReleaseWorkflow = `${releaseRepo}/.github/workflows/herdr-voice-release.yml`;

/** `gh`'s arguments that verify `file` was attested by the mod's release workflow, run for the tag `tag`. */
export function attestationArgs(file: string, tag: string): string[] {
  return ["attestation", "verify", file, "-R", releaseRepo, "--signer-workflow", modReleaseWorkflow, "--source-ref", `refs/tags/${tag}`];
}

/**
 * The attestation check through `gh` (2.49 or newer, with GH_TOKEN in CI). A failure is tried once more, as the
 * downloads are, so one failed API call does not turn main red.
 */
export function ghAttestation(file: string, tag: string, runGh: (args: string[]) => { status: number; output: string } = (args) => run("gh", args, { cwd: dirname(file) })): string | null {
  let last = "";
  for (let n = 1; n <= 2; n++) {
    const r = runGh(attestationArgs(file, tag));
    if (r.status === 0) return null;
    last = r.output.trim() || `gh exited with ${r.status}`;
  }
  return last;
}

/**
 * Downloads `url` of the release `tag`. A 404 fails at once as not published; another HTTP error or a network failure
 * (the body's included) is tried again, then fails with the last one.
 */
async function download(url: string, tag: string, opts: GalleryOptions): Promise<Buffer> {
  const fetchFn = opts.fetch ?? fetch;
  const delay = opts.retryDelayMs ?? retryDelayMs;
  let last: GalleryFailure | undefined;
  for (let n = 1; n <= attempts; n++) {
    if (n > 1 && delay > 0) await new Promise((r) => setTimeout(r, delay * (n - 1)));
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(fetchTimeoutMs) });
      if (r.status === 404) throw new GalleryFailure("release", `release ${tag} has no ${url.split("/").pop()} (HTTP 404): it does not exist or is not published`);
      if (!r.ok) {
        last = new GalleryFailure("http", `${url} answered HTTP ${r.status} ${r.statusText}`.trimEnd() + ` (${attempts} tries)`);
        continue;
      }
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (e instanceof GalleryFailure) throw e;
      last = new GalleryFailure("network", `cannot download ${url}: ${(e as Error).message} (${attempts} tries)`);
    }
  }
  throw last as GalleryFailure;
}

function* listTree(dir: string, prefix = ""): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) yield* listTree(join(dir, e.name), rel);
    else yield rel;
  }
}

/**
 * Downloads the published release `version`, checks its zip against its SHA256SUMS and returns its files, by their
 * place in the gallery folder.
 */
async function releasedFiles(version: string, opts: GalleryOptions): Promise<Map<string, Buffer>> {
  const tag = releaseTag("herdr-voice", version);
  const name = `herdr-voice-${version}.zip`;
  const sums = (await download(assetUrl(tag, sumsAsset), tag, opts)).toString("utf8");
  const bytes = await download(assetUrl(tag, name), tag, opts);
  const want = parseSums(sums).get(name);
  const got = createHash("sha256").update(bytes).digest("hex");
  if (want !== got) throw new GalleryFailure("checksum", `${name} has SHA-256 ${got}, but ${tag}'s ${sumsAsset} says ${want ?? "nothing"}`);
  const dir = mkdtempSync(join(tmpdir(), "herdr-voice-gallery-"));
  try {
    writeFileSync(join(dir, name), bytes);
    const attested = opts.attestation?.(join(dir, name), tag);
    if (attested) throw new GalleryFailure("attestation", `${name} of ${tag} does not verify against its build attestation: ${attested}`);
    const out = join(dir, "out");
    const r = run("unzip", ["-q", name, "-d", out], { cwd: dir });
    if (r.status !== 0) throw new GalleryFailure("release", `cannot unzip ${name}: ${r.output.trim()}`);
    return new Map([...listTree(out)].map((f) => [galleryPath(f), readFileSync(join(out, f))]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Checks the gallery folder against the published release its mod.json names. */
export async function checkGallery(root: string, opts: GalleryOptions = {}): Promise<{ problems: ToolProblem[]; notes: string[] }> {
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const folder = join(root, galleryDir);
  if (!existsSync(folder)) {
    notes.push(`${galleryDir}: no gallery folder yet; \`just gallery-gen\` writes it after a release`);
    return { problems, notes };
  }
  const modJson = `${galleryDir}/mods/herdr-voice/mod.json`;
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(join(root, modJson), "utf8")) as { version?: unknown }).version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "string" || !semver.test(version)) {
    problems.push({ file: modJson, rule: "gallery.version", message: "must exist and name the mod's version, as the release zip's mod.json does" });
    return { problems, notes };
  }
  let released: Map<string, Buffer>;
  try {
    released = await releasedFiles(version, opts);
  } catch (e) {
    if (!(e instanceof GalleryFailure)) throw e;
    problems.push({ file: modJson, rule: `gallery.${e.rule}`, message: e.message });
    return { problems, notes };
  }
  const fix = `; run \`just gallery-gen ${version}\``;
  const present = new Set(listTree(folder));
  for (const [f, bytes] of released) {
    const file = `${galleryDir}/${f}`;
    if (!present.has(f)) problems.push({ file, rule: "gallery.missing", message: `is in the release ${version} but not here${fix}` });
    else if (!readFileSync(join(folder, f)).equals(bytes)) problems.push({ file, rule: "gallery.differs", message: `differs from the release ${version}${fix}` });
  }
  for (const f of present) {
    if (!released.has(f)) problems.push({ file: `${galleryDir}/${f}`, rule: "gallery.extra", message: `is not in the release ${version}${fix}` });
  }
  return { problems, notes };
}

/** Replaces the gallery folder with the published release `version`; changes nothing when it cannot. */
export async function writeGallery(root: string, version: string, opts: GalleryOptions = {}): Promise<void> {
  if (!semver.test(version)) throw new Error(`${version} is not a version`);
  const files = await releasedFiles(version, opts);
  const folder = join(root, galleryDir);
  const next = `${folder}.new`;
  rmSync(next, { recursive: true, force: true });
  for (const [f, bytes] of files) {
    mkdirSync(dirname(join(next, f)), { recursive: true });
    writeFileSync(join(next, f), bytes);
  }
  rmSync(folder, { recursive: true, force: true });
  renameSync(next, folder);
}

if (import.meta.main) {
  const { repoRoot } = await import("../lib/repo.ts");
  const { reportTool } = await import("../lib/tools.ts");
  const [cmd, version, ...rest] = process.argv.slice(2);
  if (cmd === "write" && version && rest.length === 0) {
    try {
      await writeGallery(repoRoot, version);
      console.log(`gallery-gen: wrote ${galleryDir} from herdr-voice ${version}; commit it`);
    } catch (e) {
      console.error(`gallery-gen: ${(e as Error).message}`);
      process.exit(1);
    }
  } else if (cmd === undefined || (cmd === "--attestation" && version === undefined)) {
    const attest = cmd === "--attestation";
    const { problems, notes } = await checkGallery(repoRoot, attest ? { attestation: ghAttestation } : {});
    reportTool(attest ? "gallery-release-verify" : "gallery-verify", problems, notes);
  } else {
    console.error("usage: node scripts/check/gallery.ts [--attestation | write <version>]");
    process.exit(2);
  }
}
