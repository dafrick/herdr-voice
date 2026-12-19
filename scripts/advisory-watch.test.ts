import { test } from "node:test";
import assert from "node:assert/strict";
import { advisoryProblems, inRange, lockedVersions, packageKey } from "./advisory-watch.ts";
import type { Advisory } from "./advisory-watch.ts";

const lock = (sys: string) => `[[package]]\nname = "aws-lc-rs"\nversion = "1.20.0"\n\n[[package]]\nname = "aws-lc-sys"\nversion = "${sys}"\n`;
const advisory = (id: string, ...v: [string, string][]): Advisory => ({ ghsa_id: id, vulnerabilities: v.map(([name, range]) => ({ package: { name }, vulnerable_version_range: range })) });

test("reads the locked crates, and the AWS-LC release aws-lc-sys bundles", () => {
  const { versions, problems } = lockedVersions(lock("0.48.0"));
  assert.deepEqual([...versions], [["aws-lc-rs", "1.20.0"], ["aws-lc-sys", "0.48.0"], ["aws-lc", "5.16.0"]]);
  assert.deepEqual(problems, []);
  assert.match(lockedVersions(lock("0.49.0")).problems.join(), /aws-lc-sys 0.49.0 is not in bundledAwsLc/);
});

test("reads GitHub's ranges, with their spaces and v prefixes", () => {
  assert.equal(inRange("1.20.0", ">= 1.8.0, < 1.17.4"), false);
  assert.equal(inRange("1.17.3", ">= 1.8.0, < 1.17.4"), true);
  assert.equal(inRange("1.18.0", "= 1.18.0"), true);
  assert.equal(inRange("5.16.0", " < v1.71.0"), false);
  assert.equal(inRange("1.45.0", ">= v1.41, < v1.69.0"), true);
  assert.equal(inRange("5.16.0", "AWS-LC-FIPS-3.0.0"), null);
});

test("names: the crates and AWS-LC count, FIPS builds do not", () => {
  assert.equal(packageKey("aws-lc-sys "), "aws-lc-sys");
  assert.equal(packageKey("AWS-LC 4.x"), "aws-lc");
  assert.equal(packageKey("AWS-LC-FIPS 3.x"), null);
  assert.equal(packageKey("aws-lc-fips-sys"), null);
});

test("fails on an advisory that affects a locked version, or one it cannot read; passes on patched ones", () => {
  const { versions } = lockedVersions(lock("0.48.0"));
  // GHSA-xv35-xp83-5wrf as published: every range excludes the locked versions.
  const patched = advisory("GHSA-xv35-xp83-5wrf", ["aws-lc-rs", ">= 1.8.0, < 1.17.4"], ["aws-lc-rs", "= 1.18.0"], ["aws-lc-sys", "< 0.45.0"], ["aws-lc-fips-sys", "< 0.13.17"]);
  assert.deepEqual(advisoryProblems("aws/aws-lc-rs", [patched], versions), []);
  const hit = advisory("GHSA-new1", ["aws-lc-sys", ">= 0.40.0, < 0.49.0"]);
  assert.match(advisoryProblems("aws/aws-lc-rs", [hit], versions).join(), /GHSA-new1 affects aws-lc-sys 0.48.0/);
  const lib = advisory("GHSA-new2", ["AWS-LC", "< 5.17.0"], ["AWS-LC-FIPS 3.x", ">= 3.0.0, < 3.6.0"]);
  assert.match(advisoryProblems("aws/aws-lc", [lib], versions).join(), /GHSA-new2 affects aws-lc 5.16.0/);
  const odd = advisory("GHSA-new3", ["AWS-LC", "before 5.20"]);
  assert.match(advisoryProblems("aws/aws-lc", [odd], versions).join(), /cannot read/);
  assert.deepEqual(advisoryProblems("aws/aws-lc", [advisory("GHSA-old", ["AWS-LC", ">= AWS-LC-FIPS-3.0.0, < AWS-LC-FIPS-3.2.0"])], versions), []);
});
