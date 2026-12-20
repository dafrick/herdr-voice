import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkEnv, checkMods, missingThisCalls, modFolders } from "./mod.ts";
import { makeTree } from "../lib/fixture.ts";
import { run } from "../lib/tools.ts";

const haveHerdr = run("herdr-app", ["--version"], { cwd: "/" }).status !== 127;
const good = `import { View, div } from "gpui-kit";\nexport default class M extends View { render() { return div(); } }\n`;

test("finds every module's mod/ folder", () => {
  const root = makeTree({ "modules/a/mod/main.js": good, "modules/b/README.md": "", "modules/c/mod/mod.json": "{}" });
  assert.deepEqual(modFolders(root), ["modules/a/mod", "modules/c/mod"]);
});

test("runs herdr-app headless with the XDG folders under the dev folder", () => {
  const env = checkEnv("/w/.dev", { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", HOME: "/home/x", PATH: "/bin" });
  assert.equal(env.DISPLAY, undefined);
  assert.equal(env.WAYLAND_DISPLAY, undefined);
  assert.equal(env.XDG_DATA_HOME, "/w/.dev/mod-check/share");
  assert.equal(env.XDG_CONFIG_HOME, "/w/.dev/mod-check/config");
  assert.equal(env.HOME, "/w/.dev/mod-check/home");
  assert.equal(env.PATH, "/bin");
});

test("passes on a mod that loads and renders", { skip: !haveHerdr && "herdr-app not on PATH" }, () => {
  const root = makeTree({ "modules/m/mod/main.js": good, "modules/m/mod/mod.json": "{}" });
  const { problems } = checkMods(root, join(root, ".dev"));
  assert.deepEqual(problems, []);
  // herdr-app's files stay under the dev folder.
  assert.ok(existsSync(join(root, ".dev/mod-check/share")));
});

test("fails on a mod that throws when it renders, naming the folder", { skip: !haveHerdr && "herdr-app not on PATH" }, () => {
  const bad = good.replace("return div();", "return undefinedThing();");
  const root = makeTree({ "modules/m/mod/main.js": bad, "modules/m/mod/mod.json": "{}" });
  const { problems } = checkMods(root, join(root, ".dev"));
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, "modules/m/mod");
  assert.equal(problems[0].rule, "mod.herdr-app-check");
});

test("passes on the repo's own mods", { skip: !haveHerdr && "herdr-app not on PATH" }, () => {
  const root = new URL("../..", import.meta.url).pathname;
  assert.deepEqual(checkMods(root, join(makeTree({}), ".dev")).problems, []);
});

test("flags a call of a method its class does not have, as a rebase that dropped one leaves (review of #76)", () => {
  const files: Record<string, string> = {
    "mod/main.js": ["class Mic {", "  run() {", "    await this.call(\"dictation.cancel\", { id });", "    this.window = 1;", "    await this.client.dropHandled;", "    this.stop?.(id);", "  }", "}"].join("\n"),
  };
  const out = [
    "mod/main.js(3,16): error TS2339: Property 'call' does not exist on type 'Mic'.",
    // Not a call on `this`: a field set by Object.assign, a property of another object.
    "mod/main.js(4,10): error TS2339: Property 'window' does not exist on type 'Mic'.",
    "mod/main.js(5,23): error TS2339: Property 'dropHandled' does not exist on type 'RpcClient'.",
    "mod/main.js(6,10): error TS2339: Property 'stop' does not exist on type 'Mic'.",
    "mod/main.js(2,3): error TS7006: Parameter 't' implicitly has an 'any' type.",
  ].join("\n");
  assert.deepEqual(missingThisCalls(out, (f) => files[f]), [
    { file: "mod/main.js", line: 3, name: "call", type: "Mic" },
    { file: "mod/main.js", line: 6, name: "stop", type: "Mic" },
  ]);
});
