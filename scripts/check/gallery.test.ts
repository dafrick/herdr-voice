import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attestationArgs, checkGallery, ghAttestation, galleryDir, galleryPath, writeGallery } from "./gallery.ts";
import type { Fetch } from "./earful-lock.ts";
import { makeTree } from "../lib/fixture.ts";
import { assetUrl, formatSums } from "../lib/release.ts";
import { run } from "../lib/tools.ts";

const modJson = (version: string) => JSON.stringify({ version, place: "none" });

/** The files of a release zip: the mod folder, RECIPE.md, preview.png and LICENSE in one level. */
const zipFiles = (version: string): Record<string, string> => ({
  "mod.json": modJson(version),
  "main.js": "// mic\n",
  "keys.json": "{}\n",
  "icons/mic.svg": "<svg/>",
  "RECIPE.md": "# herdr-voice: local dictation for Linux\n",
  "preview.png": "png",
  LICENSE: "MIT\n",
});

function zipOf(files: Record<string, string>): Buffer {
  const dir = makeTree(files);
  const r = run("zip", ["-X", "-q", "out.zip", ...Object.keys(files)], { cwd: dir });
  assert.equal(r.status, 0, r.output);
  return readFileSync(join(dir, "out.zip"));
}

/** Published releases of the mod, each a zip and its SHA256SUMS; every other URL is a 404. */
function releases(byVersion: Record<string, Buffer>, sumsFor: (zip: Buffer) => string = sha256): { fetch: Fetch; asked: string[] } {
  const asked: string[] = [];
  const served = new Map<string, Buffer | string>();
  for (const [v, zip] of Object.entries(byVersion)) {
    const name = `herdr-voice-${v}.zip`;
    served.set(assetUrl(`herdr-voice-v${v}`, name), zip);
    served.set(assetUrl(`herdr-voice-v${v}`, "SHA256SUMS"), formatSums(new Map([[name, sumsFor(zip)]])));
  }
  const fetch: Fetch = async (u) => {
    asked.push(u);
    const body = served.get(u);
    return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body, { status: 200 });
  };
  return { fetch, asked };
}

function sha256(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

/** A repo whose gallery folder holds the release's files as `galleryPath` places them, changed by `edit`. */
function repoWithGallery(version: string, edit: Record<string, string | null> = {}): string {
  const files: Record<string, string> = {};
  for (const [f, body] of Object.entries(zipFiles(version))) files[join(galleryDir, galleryPath(f))] = body;
  for (const [f, body] of Object.entries(edit)) {
    if (body === null) delete files[join(galleryDir, f)];
    else files[join(galleryDir, f)] = body;
  }
  return makeTree({ "README.md": "x\n", ...files });
}

const rules = (r: { problems: { rule: string }[] }) => r.problems.map((p) => p.rule);

test("the gallery places RECIPE.md, preview.png and keys.json at its top and the rest, the licence too, in mods/herdr-voice/", () => {
  assert.equal(galleryPath("RECIPE.md"), "RECIPE.md");
  assert.equal(galleryPath("preview.png"), "preview.png");
  // herdr.dev/mods and herdr-app's installers read a mod's keys.json next to RECIPE.md, and merge it into the person's.
  assert.equal(galleryPath("keys.json"), "keys.json");
  assert.equal(galleryPath("LICENSE"), "mods/herdr-voice/LICENSE");
  assert.equal(galleryPath("icons/mic.svg"), "mods/herdr-voice/icons/mic.svg");
});

test("a gallery folder that is the published release passes", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const r = await checkGallery(repoWithGallery("0.1.0"), { fetch });
  assert.deepEqual(r.problems, []);
});

test("no gallery folder before the first release passes, with a note", async () => {
  const { fetch, asked } = releases({});
  const r = await checkGallery(makeTree({ "README.md": "x\n" }), { fetch });
  assert.deepEqual(r.problems, []);
  assert.match(r.notes.join("\n"), /no gallery folder yet/);
  assert.deepEqual(asked, []);
});

test("a file changed, missing or added in the gallery folder fails and is named", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const changed = await checkGallery(repoWithGallery("0.1.0", { "mods/herdr-voice/main.js": "// edited\n" }), { fetch });
  assert.deepEqual(rules(changed), ["gallery.differs"]);
  assert.match(changed.problems[0].file, /mods\/herdr-voice\/main\.js$/);
  const missing = await checkGallery(repoWithGallery("0.1.0", { "preview.png": null }), { fetch });
  assert.deepEqual(rules(missing), ["gallery.missing"]);
  // keys.json sits at the top, not in mods/herdr-voice/ as in the zip.
  const added = await checkGallery(repoWithGallery("0.1.0", { "mods/herdr-voice/keys.json": "{}\n" }), { fetch });
  assert.deepEqual(rules(added), ["gallery.extra"]);
  assert.match(added.problems[0].file, /mods\/herdr-voice\/keys\.json$/);
});

test("a gallery folder whose mod.json names an unpublished version fails", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const r = await checkGallery(repoWithGallery("0.2.0"), { fetch });
  assert.deepEqual(rules(r), ["gallery.release"]);
  assert.match(r.problems[0].message, /herdr-voice-v0\.2\.0/);
});

test("a gallery folder without a readable mod.json fails", async () => {
  const { fetch } = releases({});
  const r = await checkGallery(repoWithGallery("0.1.0", { "mods/herdr-voice/mod.json": "{" }), { fetch });
  assert.deepEqual(rules(r), ["gallery.version"]);
});

test("a zip whose checksum is not the release's SHA256SUMS fails", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) }, () => "0".repeat(64));
  const r = await checkGallery(repoWithGallery("0.1.0"), { fetch });
  assert.deepEqual(rules(r), ["gallery.checksum"]);
});

/** `inner`, but the first `failures` requests for each URL get `fail()` (an HTTP status or a thrown error). */
function flaky(inner: Fetch, failures: number, fail: () => Response): { fetch: Fetch; tries: Map<string, number> } {
  const tries = new Map<string, number>();
  const fetch: Fetch = async (u, init) => {
    const n = (tries.get(u) ?? 0) + 1;
    tries.set(u, n);
    return n <= failures ? fail() : inner(u, init);
  };
  return { fetch, tries };
}

const noWait = { retryDelayMs: 0 };

test("only a 404 means not published: it is not retried", async () => {
  const { fetch, asked } = releases({});
  const r = await checkGallery(repoWithGallery("0.1.0"), { fetch, ...noWait });
  assert.deepEqual(rules(r), ["gallery.release"]);
  assert.match(r.problems[0].message, /not published/);
  assert.equal(asked.length, 1);
});

test("another HTTP error is retried, and passes when a retry does", async () => {
  const { fetch: inner } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const { fetch, tries } = flaky(inner, 2, () => new Response("busy", { status: 503 }));
  assert.deepEqual((await checkGallery(repoWithGallery("0.1.0"), { fetch, ...noWait })).problems, []);
  assert.ok([...tries.values()].every((n) => n === 3));
});

test("an HTTP error that stays fails with its status, not as unpublished", async () => {
  const { fetch: inner } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const { fetch, tries } = flaky(inner, 99, () => new Response("oops", { status: 500 }));
  const r = await checkGallery(repoWithGallery("0.1.0"), { fetch, ...noWait });
  assert.deepEqual(rules(r), ["gallery.http"]);
  assert.match(r.problems[0].message, /HTTP 500/);
  assert.doesNotMatch(r.problems[0].message, /not published/);
  assert.deepEqual([...tries.values()], [3]);
});

test("a network failure is retried, and one that stays fails with its error, locally too", async () => {
  const { fetch: inner } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const throws = () => {
    throw new Error("connection reset");
  };
  const once = flaky(inner, 1, throws);
  assert.deepEqual((await checkGallery(repoWithGallery("0.1.0"), { fetch: once.fetch, ...noWait })).problems, []);
  const always = flaky(inner, 99, throws);
  const ci = process.env.CI;
  try {
    delete process.env.CI;
    const r = await checkGallery(repoWithGallery("0.1.0"), { fetch: always.fetch, ...noWait });
    assert.deepEqual(rules(r), ["gallery.network"]);
    assert.match(r.problems[0].message, /connection reset/);
    assert.deepEqual([...always.tries.values()], [3]);
  } finally {
    if (ci !== undefined) process.env.CI = ci;
  }
});

test("writing the gallery from a published release replaces the folder, which then passes", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")), "0.2.0": zipOf(zipFiles("0.2.0")) });
  const root = repoWithGallery("0.1.0", { "mods/herdr-voice/old.js": "gone\n" });
  await writeGallery(root, "0.2.0", { fetch });
  assert.ok(!existsSync(join(root, galleryDir, "mods/herdr-voice/old.js")));
  assert.equal(readFileSync(join(root, galleryDir, "mods/herdr-voice/mod.json"), "utf8"), modJson("0.2.0"));
  assert.equal(readFileSync(join(root, galleryDir, "RECIPE.md"), "utf8"), "# herdr-voice: local dictation for Linux\n");
  assert.deepEqual((await checkGallery(root, { fetch, ...noWait })).problems, []);
});

test("writing the gallery from an unpublished release changes nothing", async () => {
  const { fetch } = releases({ "0.1.0": zipOf(zipFiles("0.1.0")) });
  const root = repoWithGallery("0.1.0");
  await assert.rejects(writeGallery(root, "0.3.0", { fetch }), /herdr-voice-v0\.3\.0/);
  assert.equal(readFileSync(join(root, galleryDir, "mods/herdr-voice/mod.json"), "utf8"), modJson("0.1.0"));
});

test("with attestation, the release zip's build attestation is verified with gh against this repository", async () => {
  const zip = zipOf(zipFiles("0.1.0"));
  const { fetch } = releases({ "0.1.0": zip });
  const seen: { name: string; bytes: Buffer }[] = [];
  const ok = await checkGallery(repoWithGallery("0.1.0"), {
    fetch,
    attestation: (file, tag) => {
      assert.equal(tag, "herdr-voice-v0.1.0");
      seen.push({ name: file.split("/").pop()!, bytes: readFileSync(file) });
      return null;
    },
  });
  assert.deepEqual(ok.problems, []);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, "herdr-voice-0.1.0.zip");
  assert.ok(seen[0].bytes.equals(zip), "the zip SHA256SUMS names");
  const bad = await checkGallery(repoWithGallery("0.1.0"), { fetch, attestation: () => "no attestation found" });
  assert.deepEqual(rules(bad), ["gallery.attestation"]);
  assert.match(bad.problems[0].message, /herdr-voice-0\.1\.0\.zip.*no attestation found/);
});

test("gh is asked to verify the zip by the mod's release workflow, run for the release's tag", () => {
  assert.deepEqual(attestationArgs("/tmp/x/herdr-voice-0.1.0.zip", "herdr-voice-v0.1.0"), [
    "attestation", "verify", "/tmp/x/herdr-voice-0.1.0.zip", "-R", "dafrick/herdr-voice",
    "--signer-workflow", "dafrick/herdr-voice/.github/workflows/herdr-voice-release.yml",
    "--source-ref", "refs/tags/herdr-voice-v0.1.0",
  ]);
});

test("a failed gh is tried once more; a failure that stays is the answer", () => {
  const answers = [{ status: 1, output: "HTTP 502" }, { status: 0, output: "" }];
  let calls = 0;
  assert.equal(ghAttestation("/tmp/x/z.zip", "herdr-voice-v0.1.0", () => answers[calls++]), null);
  assert.equal(calls, 2);
  calls = 0;
  assert.equal(ghAttestation("/tmp/x/z.zip", "herdr-voice-v0.1.0", () => (calls++, { status: 1, output: "no attestation" })), "no attestation");
  assert.equal(calls, 2);
});
