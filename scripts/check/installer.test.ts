import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkInstaller, latestInstallerUrl, verifyInstaller } from "./installer.ts";
import type { InstallerFetch } from "./installer.ts";
import { makeTree } from "../lib/fixture.ts";
import { assetUrl, formatSums, installerTemplate, renderInstaller } from "../lib/release.ts";

const template = "#!/bin/sh\nmain() {\n  version='@VERSION@'\n  earful_version='@EARFUL_VERSION@'\n  printf '%s\\n' \"$version $earful_version\"\n}\nmain \"$@\"\n";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("the committed template passes", () => {
  const { problems } = checkInstaller(new URL("../..", import.meta.url).pathname);
  assert.deepEqual(problems, []);
});

test("shellcheck's findings fail the check, by line", () => {
  const root = makeTree({ [installerTemplate]: `${template}echo $UNQUOTED_VAR\n` });
  const { problems } = checkInstaller(root);
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0].file, installerTemplate);
  assert.equal(problems[0].line, 8);
  assert.match(problems[0].rule, /^installer\.SC2086$/);
});

test("a template without its placeholders fails the check", () => {
  const root = makeTree({ [installerTemplate]: "#!/bin/sh\nversion='0.1.0'\n" });
  const { problems } = checkInstaller(root);
  assert.match(problems.map((p) => p.message).join(), /@VERSION@ must be on exactly one line, not 0/);
});

/** A fake GitHub: `latest` is where releases/latest redirects, `assets` what each download URL serves. */
function github(latest: string, assets: Record<string, string>): InstallerFetch {
  return async (url, init) => {
    if (url === latestInstallerUrl) {
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: assetUrl(latest, "install.sh") } });
    }
    const body = assets[url];
    return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
  };
}

/** `git show <tag>:<path>` in a clone holding tag herdr-voice-v0.2.0 with the template and earful.lock.json. */
const show = (tag: string, path: string): string | null => {
  if (tag !== "herdr-voice-v0.2.0") return null;
  if (path === installerTemplate) return template;
  if (path === "modules/herdr-voice/mod/earful.lock.json") return `{ "version": "0.1.1" }`;
  return null;
};

test("the latest release's install.sh must be its tag's template with its versions, listed in its SHA256SUMS", async () => {
  const tag = "herdr-voice-v0.2.0";
  const good = renderInstaller(template, "0.2.0", "0.1.1");
  const ok = await verifyInstaller({ fetch: github(tag, { [assetUrl(tag, "install.sh")]: good, [assetUrl(tag, "SHA256SUMS")]: formatSums(new Map([["install.sh", sha256(good)]])) }), show });
  assert.deepEqual(ok.problems, []);
  assert.match(ok.notes.join(), /herdr-voice-v0\.2\.0's install\.sh is its template/);

  const changed = `${good}# changed\n`;
  const bad = await verifyInstaller({ fetch: github(tag, { [assetUrl(tag, "install.sh")]: changed, [assetUrl(tag, "SHA256SUMS")]: formatSums(new Map([["install.sh", sha256(changed)]])) }), show });
  assert.match(bad.problems.map((p) => p.message).join(), /is not modules\/herdr-voice\/install\.sh at herdr-voice-v0\.2\.0 with version 0\.2\.0/);

  const unlisted = await verifyInstaller({ fetch: github(tag, { [assetUrl(tag, "install.sh")]: good, [assetUrl(tag, "SHA256SUMS")]: formatSums(new Map([["herdr-voice-0.2.0.zip", "a".repeat(64)]])) }), show });
  assert.match(unlisted.problems.map((p) => p.message).join(), /SHA256SUMS of herdr-voice-v0\.2\.0 has no line for install\.sh/);
});

test("a latest release from before the installer is a note; one whose tag has the template but no asset fails", async () => {
  const before = await verifyInstaller({ fetch: github("herdr-voice-v0.1.5", {}), show });
  assert.deepEqual(before.problems, []);
  assert.match(before.notes.join(), /herdr-voice-v0\.1\.5 predates the installer/);
  const missing = await verifyInstaller({ fetch: github("herdr-voice-v0.2.0", {}), show });
  assert.match(missing.problems.map((p) => p.message).join(), /herdr-voice-v0\.2\.0 has no install\.sh, but its tag has modules\/herdr-voice\/install\.sh/);
});

test("Latest must be a mod release", async () => {
  const r = await verifyInstaller({ fetch: github("earful-v0.2.0", {}), show });
  assert.match(r.problems.map((p) => p.message).join(), /releases\/latest is earful-v0\.2\.0, not a herdr-voice release/);
});

test("after a release, releases/latest must be the tag just released; it is asked again before failing", async () => {
  const tag = "herdr-voice-v0.2.0";
  const good = renderInstaller(template, "0.2.0", "0.1.1");
  const assets = { [assetUrl(tag, "install.sh")]: good, [assetUrl(tag, "SHA256SUMS")]: formatSums(new Map([["install.sh", sha256(good)]])) };
  const ok = await verifyInstaller({ fetch: github(tag, assets), show, expectTag: tag, retryDelayMs: 0 });
  assert.deepEqual(ok.problems, []);

  let asked = 0;
  const stale: InstallerFetch = async (url, init) => {
    if (url === latestInstallerUrl) asked++;
    return github("herdr-voice-v0.1.5", assets)(url, init);
  };
  const r = await verifyInstaller({ fetch: stale, show, expectTag: tag, retryDelayMs: 0 });
  assert.match(r.problems.map((p) => p.message).join(), /releases\/latest is herdr-voice-v0\.1\.5, not herdr-voice-v0\.2\.0, the release just published/);
  assert.equal(asked, 3);

  // Latest moves to the new release on the second try.
  let tries = 0;
  const late: InstallerFetch = async (url, init) => github(url === latestInstallerUrl && tries++ === 0 ? "herdr-voice-v0.1.5" : tag, assets)(url, init);
  assert.deepEqual((await verifyInstaller({ fetch: late, show, expectTag: tag, retryDelayMs: 0 })).problems, []);
});

test("a pre-release is never Latest, so after one there is nothing to check", async () => {
  const r = await verifyInstaller({ fetch: github("herdr-voice-v0.1.5", {}), show, expectTag: "herdr-voice-v0.3.0-rc.1", retryDelayMs: 0 });
  assert.deepEqual(r.problems, []);
  assert.match(r.notes.join(), /herdr-voice-v0\.3\.0-rc\.1 is a pre-release, which is never Latest/);
});

test("an expected tag that is not a herdr-voice tag is refused", async () => {
  const r = await verifyInstaller({ fetch: github("herdr-voice-v0.1.5", {}), show, expectTag: "earful-v0.2.0", retryDelayMs: 0 });
  assert.match(r.problems.map((p) => p.message).join(), /earful-v0\.2\.0 is not a herdr-voice release tag/);
});
