import { test } from "node:test";
import assert from "node:assert/strict";
import { checkModules, publishedPaths } from "./module.ts";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTree, writeTree } from "../lib/fixture.ts";

const earfulContributing = "# Contributing\n\n## Published interface\n\n- `schema/`\n- `clients/ts/`\n\n## Other\n\n- `src/`\n";

function goodTree(): string {
  return makeTree({
    justfile: "import 'modules/earful/justfile'\nimport \"modules/mod/justfile\"\n",
    "modules/earful/CONTRIBUTING.md": earfulContributing,
    "modules/earful/justfile": "build:\n    cargo build --manifest-path {{source_directory()}}/Cargo.toml\n",
    "modules/earful/Cargo.toml": "[workspace]\nmembers = [\"crates/proto\"]\n",
    "modules/earful/crates/proto/src/lib.rs": "pub struct Hello;\n",
    "modules/earful/schema/earful.openrpc.json": "{}\n",
    "modules/mod/CONTRIBUTING.md": "# Contributing\n",
    "modules/mod/justfile": "gen:\n    cp ../earful/schema/earful.openrpc.json mod/\n",
    "modules/mod/package.json": "{\"dependencies\": {\"@earful/client\": \"file:../earful/clients/ts\"}}\n",
    "modules/mod/main.js": "import { connect } from \"../earful/clients/ts/index.js\";\n// see modules/mod/README.md\n",
    "modules/mod/README.md": "Uses [Earful](../earful/crates/proto/src/lib.rs) docs links are not code.\n",
  });
}

const found = (root: string) => checkModules(root).map((p) => `${p.file}:${p.line ?? ""}: ${p.rule}`);

test("reads a module's published interface from its CONTRIBUTING.md", () => {
  assert.deepEqual(publishedPaths(goodTree(), "earful"), ["schema/", "clients/ts/"]);
  assert.deepEqual(publishedPaths(goodTree(), "mod"), []);
});

test("passes when modules use only published paths", () => {
  assert.deepEqual(checkModules(goodTree()), []);
});

test("fails on an import from another module's source and names it", () => {
  const root = goodTree();
  writeTree(root, { "modules/mod/main.js": "import { Hello } from \"../earful/crates/proto/src/lib.rs\";\n" });
  const problems = checkModules(root);
  assert.deepEqual(found(root), ["modules/mod/main.js:1: module.reach-in"]);
  assert.match(problems[0].message, /modules\/earful\/crates\/proto\/src\/lib\.rs/);
});

test("fails on a Cargo path dependency into another module", () => {
  const root = goodTree();
  writeTree(root, { "modules/mod/Cargo.toml": "[dependencies]\nproto = { path = \"../earful/crates/proto\" }\n" });
  assert.deepEqual(found(root), ["modules/mod/Cargo.toml:2: module.reach-in"]);
});

test("fails on a repo-root path into another module in a build file", () => {
  const root = goodTree();
  writeTree(root, { "modules/mod/justfile": "x:\n    cat modules/earful/crates/proto/src/lib.rs\n" });
  assert.deepEqual(found(root), ["modules/mod/justfile:2: module.reach-in"]);
});

test("fails when a module uses a module that publishes nothing", () => {
  const root = goodTree();
  writeTree(root, { "modules/earful/crates/proto/build.rs": "// reads ../../../mod/main.js\n" });
  assert.deepEqual(found(root), ["modules/earful/crates/proto/build.rs:1: module.reach-in"]);
});

test("fails when a module's justfile is not imported by the root justfile", () => {
  const root = goodTree();
  writeTree(root, { justfile: "import 'modules/earful/justfile'\n" });
  assert.deepEqual(found(root), ["justfile:: module.justfile-import"]);
});

test("fails on a symlink that points into another module", () => {
  const root = goodTree();
  symlinkSync("../earful/crates", join(root, "modules/mod/link"));
  assert.deepEqual(found(root), ["modules/mod/link:: module.reach-in"]);
});

test("a symlink to a published path passes", () => {
  const root = goodTree();
  symlinkSync("../earful/schema", join(root, "modules/mod/schema"));
  assert.deepEqual(checkModules(root), []);
});
