// The local stamp (storyboards-as-artifacts design 5): after a green journey-check, .dev/journeys/passed.json holds a
// hash and the paths that passed with it, so a later run skips them while the hash is the same. The hash covers
// every tracked and untracked file the selection does not ignore (groups 1 and 2 of select.ts) and the environment
// the run depends on, so a push after review that only fixes a doc runs no journeys. It is taken before the run and
// after it; when they differ, a file changed during the run and no stamp is written. CI keeps no stamp.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanGitEnv } from "../lib/tools.ts";
import { ignoredBySelection } from "./select.ts";

/**
 * The environment a run depends on: the app, the Earful binary's folder, the renderer, the dev folder and the dev
 * shell's store path (which pins herdr-app and every tool).
 */
export const stampEnv = ["HERDR_APP_BIN", "EARFUL_JOURNEY_BIN_DIR", "EARFUL_JOURNEY_VK_ICD", "HERDR_VOICE_DEV_DIR", "NIX_GCROOT"];

export interface Stamp {
  hash: string;
  /** The ids of the paths that passed (run.ts `pathId`). */
  paths: string[];
}

/** The hash of every file the selection does not ignore, tracked or untracked, and of the run's environment. */
export function stampHash(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  const h = createHash("sha256");
  for (const k of stampEnv) h.update(`env ${k}=${env[k] ?? ""}\0`);
  for (const path of [...new Set(r.stdout.split("\0").filter(Boolean))].sort()) {
    if (ignoredBySelection(path)) continue;
    h.update(`${path}\0${contentOf(join(root, path))}\0`);
  }
  return h.digest("hex");
}

/** A file's content hash; a symlink's link text (git tracks the link, not what it points to); "gone" if deleted. */
function contentOf(abs: string): string {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return "gone";
  }
  if (st.isSymbolicLink()) return `link ${readlinkSync(abs)}`;
  if (st.isDirectory()) return "directory";
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

export function readStamp(file: string): Stamp | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Stamp;
  } catch {
    return null;
  }
}

/** The paths still to run: all of them, less those a stamp of the same hash says passed. */
export function pathsToRun(ids: string[], stamp: Stamp | null, hash: string): string[] {
  if (!stamp || stamp.hash !== hash) return ids;
  const passed = new Set(stamp.paths);
  return ids.filter((id) => !passed.has(id));
}

/**
 * Writes the stamp after a green run whose hash was `before` when it started and `after` when it ended: nothing when
 * they differ; else the paths that ran, added to those of a stamp with the same hash.
 */
export function writeStampAfter(file: string, before: string, after: string, ran: string[]): boolean {
  if (before !== after) return false;
  const old = readStamp(file);
  const paths = [...new Set([...(old?.hash === before ? old.paths : []), ...ran])].sort();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ hash: before, paths }, null, 2)}\n`);
  return true;
}
