import { test } from "node:test";
import assert from "node:assert/strict";
import { newestReleaseTag } from "./semver.ts";

test("the newest release tag counts pre-releases, which come before their release", () => {
  assert.equal(newestReleaseTag(["earful-v0.1.0-rc.1"], "earful"), "earful-v0.1.0-rc.1");
  assert.equal(newestReleaseTag(["earful-v0.1.0-rc.1", "earful-v0.1.0"], "earful"), "earful-v0.1.0");
  assert.equal(newestReleaseTag(["earful-v0.1.0-rc.2", "earful-v0.1.0-rc.10", "earful-v0.1.0-rc.1"], "earful"), "earful-v0.1.0-rc.10");
  assert.equal(newestReleaseTag(["earful-v0.10.0", "earful-v0.9.3", "earful-v1.0.0-alpha"], "earful"), "earful-v1.0.0-alpha");
  assert.equal(newestReleaseTag(["earful-v1.0.0-rc.1", "earful-v1.0.0-alpha"], "earful"), "earful-v1.0.0-rc.1");
  // Other modules' tags and names that are not versions do not count.
  assert.equal(newestReleaseTag(["herdr-voice-v9.0.0", "earful-vnext", "earful-v1.0"], "earful"), null);
});
