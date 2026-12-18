import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { pathsToRun, readStamp, stampHash, writeStampAfter } from "./stamp.ts";

function repo(): string {
  const root = makeTree({
    "README.md": "# Fixture\n",
    "modules/m/mod/main.js": "main\n",
    "modules/m/tests/journeys/a.journey.ts": "a\n",
    ".gitignore": ".dev/\n",
  });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: cleanGitEnv() });
  execFileSync("git", ["add", "."], { cwd: root, env: cleanGitEnv() });
  return root;
}

const env = { HERDR_APP_BIN: "/bin/herdr-app", EARFUL_JOURNEY_BIN_DIR: "/earful/bin", EARFUL_JOURNEY_VK_ICD: "/icd.json", HERDR_VOICE_DEV_DIR: "/dev", NIX_GCROOT: "/nix/store/x-env" };

test("a doc change keeps the hash; a mod change, a new file or a changed environment voids it", () => {
  const root = repo();
  const h = stampHash(root, env);
  writeTree(root, { "README.md": "# Edited\n", "docs/adrs/0001-x.md": "new\n", ".dev/junk": "x" });
  assert.equal(stampHash(root, env), h);
  writeTree(root, { "modules/m/mod/main.js": "changed\n" });
  const h2 = stampHash(root, env);
  assert.notEqual(h2, h);
  writeTree(root, { "modules/m/mod/new.js": "untracked\n" });
  assert.notEqual(stampHash(root, env), h2);
  const h3 = stampHash(root, env);
  for (const k of Object.keys(env)) assert.notEqual(stampHash(root, { ...env, [k]: "other" }), h3, k);
});

test("a stamp skips the paths that passed with the same hash, and only those", () => {
  const smoke = ["m › a.journey.ts › J › One"];
  const all = [...smoke, "m › a.journey.ts › J › Two", "m › b.journey.ts › K › Three"];
  assert.deepEqual(pathsToRun(all, { hash: "h", paths: smoke }, "h"), all.slice(1));
  assert.deepEqual(pathsToRun(all, { hash: "old", paths: all }, "h"), all);
  assert.deepEqual(pathsToRun(all, null, "h"), all);
});

test("after a green run the stamp is written, adding to one of the same hash; a file changed during the run writes none", () => {
  const dir = makeTree({});
  const file = join(dir, "passed.json");
  writeStampAfter(file, "h", "h", ["one"]);
  assert.deepEqual(readStamp(file), { hash: "h", paths: ["one"] });
  writeStampAfter(file, "h", "h", ["two"]);
  assert.deepEqual(readStamp(file), { hash: "h", paths: ["one", "two"] });
  writeStampAfter(file, "h2", "h2", ["three"]);
  assert.deepEqual(readStamp(file), { hash: "h2", paths: ["three"] });
  // Changed during the run: hash before and after differ, so nothing is written.
  writeStampAfter(file, "h3", "h4", ["four"]);
  assert.deepEqual(readStamp(file), { hash: "h2", paths: ["three"] });
});

test("a tracked symlink counts by its target, also when it points to a folder; a deleted file counts as gone", () => {
  const root = repo();
  mkdirSync(join(root, "skills/a"), { recursive: true });
  symlinkSync("../modules", join(root, "skills/link"));
  execFileSync("git", ["add", "skills/link"], { cwd: root, env: cleanGitEnv() });
  const h = stampHash(root, env);
  rmSync(join(root, "skills/link"));
  symlinkSync("../docs", join(root, "skills/link"));
  assert.notEqual(stampHash(root, env), h);
  const h2 = stampHash(root, env);
  rmSync(join(root, "modules/m/mod/main.js"));
  assert.notEqual(stampHash(root, env), h2);
});
