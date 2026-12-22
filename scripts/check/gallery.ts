// The herdr.dev/mods gallery folder (add-mod-gallery): `gallery/herdr-voice/` holds exactly a published release of
// the mod, since the gallery installs from the default branch, not from releases. RECIPE.md and preview.png sit at
// its top (the card's title, blurb and picture); the rest of the release zip, the licence too, is
// `mods/herdr-voice/`. It has no `keys.json` at its top: setup asks for the key.
//
// `just gallery-verify` (CI, when the folder changes) downloads the release its `mods/herdr-voice/mod.json` names
// and fails when that release is not published, its zip is not the one SHA256SUMS names, or the folder differs from
// it. `just gallery-gen <version>` writes the folder from a published release, after the release (CONTRIBUTING
// "Releases"). Without a network the check is a note locally and a failure in CI, like `earful-lock-verify`.
//
//   node scripts/check/gallery.ts               the check
//   node scripts/check/gallery.ts write <ver>   write the folder from the published release <ver>
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fetchTimeoutMs } from "./earful-lock.ts";
import type { Fetch } from "./earful-lock.ts";
import { assetUrl, parseSums, releaseTag, semver, sumsAsset } from "../lib/release.ts";
import { run, skipped } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/** The gallery folder, from the repository root. */
export const galleryDir = "gallery/herdr-voice";

/** The release zip's files the card reads, kept at the folder's top. */
const cardFiles = new Set(["RECIPE.md", "preview.png"]);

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
async function releasedFiles(version: string, fetchFn: Fetch): Promise<Map<string, Buffer>> {
  const tag = releaseTag("herdr-voice", version);
  const name = `herdr-voice-${version}.zip`;
  const get = (url: string) => fetchFn(url, { signal: AbortSignal.timeout(fetchTimeoutMs) });
  const sums = await get(assetUrl(tag, sumsAsset));
  const zip = sums.ok ? await get(assetUrl(tag, name)) : sums;
  if (!zip.ok) throw new GalleryFailure("release", `release ${tag} has no ${sums.ok ? name : sumsAsset} (HTTP ${zip.status}): it does not exist or is not published`);
  const bytes = Buffer.from(await zip.arrayBuffer());
  const want = parseSums(await sums.text()).get(name);
  const got = createHash("sha256").update(bytes).digest("hex");
  if (want !== got) throw new GalleryFailure("checksum", `${name} has SHA-256 ${got}, but ${tag}'s ${sumsAsset} says ${want ?? "nothing"}`);
  const dir = mkdtempSync(join(tmpdir(), "herdr-voice-gallery-"));
  try {
    writeFileSync(join(dir, name), bytes);
    const out = join(dir, "out");
    const r = run("unzip", ["-q", name, "-d", out], { cwd: dir });
    if (r.status !== 0) throw new GalleryFailure("release", `cannot unzip ${name}: ${r.output.trim()}`);
    return new Map([...listTree(out)].map((f) => [galleryPath(f), readFileSync(join(out, f))]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Checks the gallery folder against the published release its mod.json names. */
export async function checkGallery(root: string, opts: { fetch?: Fetch } = {}): Promise<{ problems: ToolProblem[]; notes: string[] }> {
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
    released = await releasedFiles(version, opts.fetch ?? fetch);
  } catch (e) {
    if (e instanceof GalleryFailure) problems.push({ file: modJson, rule: `gallery.${e.rule}`, message: e.message });
    else skipped(problems, notes, { file: modJson, rule: "gallery.network", message: `cannot reach the release ${releaseTag("herdr-voice", version)}: ${(e as Error).message}` });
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
export async function writeGallery(root: string, version: string, opts: { fetch?: Fetch } = {}): Promise<void> {
  if (!semver.test(version)) throw new Error(`${version} is not a version`);
  const files = await releasedFiles(version, opts.fetch ?? fetch);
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
  } else if (cmd === undefined) {
    const { problems, notes } = await checkGallery(repoRoot);
    reportTool("gallery-verify", problems, notes);
  } else {
    console.error("usage: node scripts/check/gallery.ts [write <version>]");
    process.exit(2);
  }
}
