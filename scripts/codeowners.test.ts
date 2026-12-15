import { test } from "node:test";
import assert from "node:assert/strict";
import { generateCodeowners, beginMarker, endMarker } from "./codeowners.ts";
import { makeTree } from "./lib/fixture.ts";

const current = `# shared\n* @owner\n\n${beginMarker}\nstale line\n${endMarker}\n\n/.github/ @owner\n`;

test("rewrites only the generated section, prefixing each module's paths", () => {
  const root = makeTree({
    "modules/b/CODEOWNERS": "# comment\n* @owner\n/schema/ @owner @other\n",
    "modules/a/CODEOWNERS": "*.lock @owner\n",
    ".github/CODEOWNERS": current,
  });
  const out = generateCodeowners(root, current);
  assert.equal(
    out,
    `# shared\n* @owner\n\n${beginMarker}\n\n# modules/a/CODEOWNERS\n/modules/a/**/*.lock @owner\n\n` +
      `# modules/b/CODEOWNERS\n/modules/b/ @owner\n/modules/b/schema/ @owner @other\n\n${endMarker}\n\n/.github/ @owner\n`,
  );
});

test("is stable: running it on its own output changes nothing", () => {
  const root = makeTree({ "modules/a/CODEOWNERS": "* @owner\n" });
  const once = generateCodeowners(root, current);
  assert.equal(generateCodeowners(root, once), once);
});

test("fails without the marker lines", () => {
  const root = makeTree({ "modules/a/CODEOWNERS": "* @owner\n" });
  assert.throws(() => generateCodeowners(root, "* @owner\n"), /marker/);
});

test("names CRLF line endings instead of missing markers", () => {
  const root = makeTree({ "modules/a/CODEOWNERS": "* @owner\n" });
  assert.throws(() => generateCodeowners(root, current.replace(/\n/g, "\r\n")), /CRLF/);
});
