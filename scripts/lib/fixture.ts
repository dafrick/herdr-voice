// Test helpers: build a throwaway repo tree for a check to run against.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const roots: string[] = [];
// Remove every fixture folder when the test process ends, whether the tests passed or not.
process.on("exit", () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * Writes `files` (path relative to the root → content) into a new temp folder and returns its path. The folder
 * is removed when the test process exits.
 */
export function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "herdr-voice-fixture-"));
  roots.push(root);
  writeTree(root, files);
  return root;
}

/** Writes or overwrites files in an existing tree; a `null` content deletes the file. */
export function writeTree(root: string, files: Record<string, string | null>): void {
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    if (content === null) {
      rmSync(abs, { force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

/** `process.env` without the GIT_* variables git exports to hooks, so a fixture's git runs can never reach the outer repo. */
export function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}
