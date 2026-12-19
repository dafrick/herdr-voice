import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAwsLc, checkBundledTable } from "./aws-lc.ts";

function target(output: string | null): string {
  const t = mkdtempSync(join(tmpdir(), "aws-lc-check-"));
  const run = join(t, "debug", "build", "aws-lc-sys", "0123456789abcdef", "run");
  mkdirSync(run, { recursive: true });
  if (output !== null) writeFileSync(join(run, "stdout"), output);
  return t;
}

test("a build that linked the bundled AWS-LC passes; a system one, or none at all, fails", () => {
  const cases: [string | null, RegExp | null][] = [
    ["cargo:rustc-link-lib=static=aws_lc_0_48_0_crypto\n", null],
    ["cargo:warning=Auto-detected system-installed AWS-LC at: /usr/include\ncargo:rustc-link-lib=crypto\n", /system AWS-LC[\s\S]*did not link its bundled/],
    [null, /no aws-lc-sys build script output/],
  ];
  for (const [output, want] of cases) {
    const t = target(output);
    try {
      const messages = checkAwsLc(t, "0.48.0").map((p) => p.message).join("\n");
      if (want) assert.match(messages, want);
      else assert.equal(messages, "");
    } finally {
      rmSync(t, { recursive: true });
    }
  }
});

test("advisory-watch's table must name the AWS-LC release aws-lc-sys bundles", () => {
  const header = '#define AWSLC_VERSION_NUMBER_STRING "5.16.0"\n';
  assert.deepEqual(checkBundledTable(header, "0.48.0", { "0.48.0": "5.16.0" }), []);
  assert.match(checkBundledTable(header, "0.48.0", { "0.48.0": "5.15.0" })[0].message, /maps aws-lc-sys 0.48.0 to 5.15.0, but it bundles AWS-LC 5.16.0/);
  assert.match(checkBundledTable(header, "0.49.0", {})[0].message, /to nothing/);
});
