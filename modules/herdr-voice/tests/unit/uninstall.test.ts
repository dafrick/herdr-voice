// "Voice: uninstall" (mod/lib/uninstall.js; herdr-app-ui spec "Uninstall from the palette", add-uninstall design 3-5)
// and copy names that never fail (mod/lib/placement.js copyFor, spec "Layout copies with names that never fail").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { SHARED_KEYS, UNINSTALLING_KEY, UNINSTALL_LEASE_MS, keepNote, layoutPlan, uninstalling, modFolder, removeModFolder, reportSummary, uninstall, withoutBindings, withoutMember, withoutOptions } from "../../mod/lib/uninstall.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { copyFor, copyName, isCopy, isOurCopy, placeMic } from "../../mod/lib/placement.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { MANIFEST_KEY, readManifest } from "../../mod/lib/manifest.js";

const mic = (props: Record<string, unknown> = {}) => ({ id: "herdr-voice-mic", content: { mod: "herdr-voice", props }, edge: "bottom", align: "end" });
const bare = (title?: string) => ({ type: "row", ...(title ? { title } : {}), children: [{ id: "main", content: { tab: {} } }] });
const withFloat = (title?: string, props: Record<string, unknown> = {}) => ({ type: "row", ...(title ? { title } : {}), children: [{ id: "main", content: { tab: {} }, floating: [mic(props)] }] });

// ---- text edits ----

test("a member is cut out with its comma; every other byte stays", () => {
  const text = '{\n  "zoom": 1.5,\n  "layouts": {\n    "main": { "pane_gaps": 8 },\n    "main-herdr-voice": { "pane_gaps": 8 }\n  },\n  "sounds": { "enabled": true }\n}\n';
  const out = withoutMember(text, ["layouts", "main-herdr-voice"]);
  assert.equal(out, '{\n  "zoom": 1.5,\n  "layouts": {\n    "main": { "pane_gaps": 8 }\n  },\n  "sounds": { "enabled": true }\n}\n');
  assert.equal(withoutMember(out, ["layouts", "main"]), '{\n  "zoom": 1.5,\n  "layouts": {},\n  "sounds": { "enabled": true }\n}\n');
  assert.equal(withoutMember(text, ["zoom"]), '{\n  "layouts": {\n    "main": { "pane_gaps": 8 },\n    "main-herdr-voice": { "pane_gaps": 8 }\n  },\n  "sounds": { "enabled": true }\n}\n');
  assert.equal(withoutMember(text, ["nothing"]), text, "nothing to remove: the text as it was");
  assert.equal(withoutMember(text, ["zoom", "x"]), text);
  assert.throws(() => withoutMember("{ not json", ["a"]));
});

test("strings with braces, commas and escapes don't confuse the cut", () => {
  const text = '{"a": "x}, \\"y\\": {", "b": [1, {"c": "]"}], "d": null}';
  assert.equal(withoutMember(text, ["b"]), '{"a": "x}, \\"y\\": {", "d": null}');
  assert.equal(withoutMember(text, ["d"]), '{"a": "x}, \\"y\\": {", "b": [1, {"c": "]"}]}');
});

test("keys.json: every herdr-voice binding goes, the person's stay; a global section setup made goes once empty", () => {
  const theirs = '{\n  "global": {\n    "ctrl-t": "tab.new",\n    "ctrl-space": "herdr-voice.toggle"\n  },\n  "terminal": { "f9": "herdr-voice.cancel", "ctrl-c": "terminal" }\n}\n';
  const r = withoutBindings(theirs);
  assert.equal(r.text, '{\n  "global": {\n    "ctrl-t": "tab.new"\n  },\n  "terminal": { "ctrl-c": "terminal" }\n}\n');
  assert.deepEqual(r.removed.map((b: { key: string }) => b.key), ["ctrl-space", "f9"]);

  const made = '{\n  "global": { "ctrl-space": "herdr-voice.toggle" },\n  "terminal": { "ctrl-c": "terminal" }\n}\n';
  assert.equal(withoutBindings(made, { globalCreated: true }).text, '{\n  "terminal": { "ctrl-c": "terminal" }\n}\n');
  assert.equal(withoutBindings(made).text, '{\n  "global": {},\n  "terminal": { "ctrl-c": "terminal" }\n}\n', "a section the person had stays");
  assert.deepEqual(withoutBindings('{"global": {"f8": "tab.new"}}'), { text: '{"global": {"f8": "tab.new"}}', removed: [] });
});

test("settings.json: the copies' options go, and `layouts` once it is empty", () => {
  const text = '{\n  "zoom": 1,\n  "layouts": {\n    "main-mic": { "pane_gaps": 8 }\n  }\n}\n';
  assert.deepEqual(withoutOptions(text, ["main-mic", "main-herdr-voice"]), { text: '{\n  "zoom": 1\n}\n', removed: ["main-mic"] });
  const mixed = '{"layouts": {"mine": {"a": true}, "main-mic": {"a": true}}}';
  assert.deepEqual(withoutOptions(mixed, ["main-mic"]), { text: '{"layouts": {"mine": {"a": true}}}', removed: ["main-mic"] });
});

// ---- what is ours ----

test("a copy is ours by its name and its content; a layout that only has the name is the person's", () => {
  assert.ok(isCopy("main-herdr-voice") && isCopy("win98-herdr-voice-3") && isCopy("main-mic") && isCopy("terminals-key"));
  assert.ok(!isCopy("mine-herdr-voice") && !isCopy("mine-mic") && !isCopy("main-herdr-voice-x"));
  assert.ok(isOurCopy("main-mic", withFloat()), "an older version's copy with the mic");
  assert.ok(isOurCopy("main-key", bare("Herdr + key")), "the mic taken out, the copy's title kept");
  assert.ok(isOurCopy("terminals-herdr-voice-2", bare("Terminals + mic")));
  assert.ok(!isOurCopy("main-mic", bare("My own")), "the person's layout that happens to be called main-mic");
  assert.ok(!isOurCopy("mine", withFloat()), "the person's layout with the mic is not a copy");
});

test("the plan: copies of every version go with their options, the person's layouts lose only the float", () => {
  const files = {
    main: { text: "{}", tree: bare() },
    "main-mic": { text: "a", tree: withFloat("Herdr + mic") },
    "terminals-key": { text: "b", tree: withFloat("Terminals + key", { hidden: true }) },
    "win98-herdr-voice": { text: "c", tree: bare("Herdr 98 + key") },
    "win98-mic": { text: "d", tree: bare("Retro") },
    mine: { text: "e", tree: withFloat("Mine") },
    work: { text: "f", tree: bare("Work") },
  };
  const settingsText = JSON.stringify({ layouts: { main: {}, "main-mic": {}, "win98-mic": {}, "main-herdr-voice": {}, mine: {} } });
  const plan = layoutPlan({ files, settingsText, manifest: readManifest(() => undefined), shown: "main-mic" });
  assert.deepEqual(new Set(plan.copies.map((c: { name: string }) => c.name)), new Set(["main-mic", "win98-herdr-voice", "terminals-key"]));
  assert.deepEqual(plan.floats.map((f: { name: string }) => f.name), ["mine"]);
  assert.equal(JSON.stringify(plan.floats[0].tree).includes("herdr-voice"), false);
  // win98-mic is the person's (no float, not our title): its options stay. main-herdr-voice has no file: stale.
  assert.deepEqual(plan.options.sort(), ["main-herdr-voice", "main-mic"].sort());
  assert.equal(plan.switchTo, "main", "from a copy, back to the layout it was made from");
  const recorded = layoutPlan({ files, settingsText, manifest: { ...readManifest(() => undefined), before: "work" }, shown: "terminals-key" });
  assert.equal(recorded.switchTo, "work", "the layout shown before, when recorded");
  assert.equal(layoutPlan({ files, settingsText, manifest: null, shown: "mine" }).switchTo, null);
});

// ---- copy names ----

test("copy names: <layout>-herdr-voice, then -2 when taken by something not ours; ours is reused", async () => {
  const herdr = (layouts: Record<string, unknown>, settings: Record<string, unknown> = {}, copies: Record<string, string> = {}) => {
    const dropped: string[] = [];
    return {
      dropped,
      layouts: () => Object.keys(layouts),
      read: async (n: string) => (n in layouts ? { text: "", tree: layouts[n] } : null),
      settingsText: async () => JSON.stringify({ layouts: settings }),
      manifest: () => ({ copies }),
      dropOptions: async (n: string) => {
        dropped.push(n);
      },
    };
  };
  assert.deepEqual(await copyFor(herdr({ main: bare() }), "main"), { name: "main-herdr-voice", reuse: false });
  assert.deepEqual(await copyFor(herdr({ main: bare(), "main-herdr-voice": bare("Mine") }), "main"), { name: "main-herdr-voice-2", reuse: false });
  assert.deepEqual(await copyFor(herdr({ main: bare() }, { "main-herdr-voice": {}, "main-mic": {} }), "main"), { name: "main-herdr-voice-2", reuse: false }, "stale options not ours: skipped");
  const ours = herdr({ main: bare() }, { "main-herdr-voice": {} }, { "main-herdr-voice": "main" });
  assert.deepEqual(await copyFor(ours, "main"), { name: "main-herdr-voice", reuse: false }, "stale options of our own copy: cleared");
  assert.deepEqual(ours.dropped, ["main-herdr-voice"]);
  assert.deepEqual(await copyFor(herdr({ main: bare(), "main-mic": withFloat("Herdr + mic") }), "main"), { name: "main-mic", reuse: true }, "an older version's copy keeps working");
  assert.deepEqual(await copyFor(herdr({ main: bare(), "main-herdr-voice": bare("Mine"), "main-herdr-voice-2": withFloat() }), "main"), { name: "main-herdr-voice-2", reuse: true });
  assert.equal(copyName("terminals"), "terminals-herdr-voice");
});

test("Add the mic on Herdr over stale options clones onto a free name and records the copy", async () => {
  const runs: [string, Record<string, unknown>][] = [];
  const values: Record<string, unknown> = {};
  let shown = "main";
  const herdr = {
    run: (cmd: string, args: Record<string, unknown>) => {
      runs.push([cmd, args]);
      if (cmd === "layout.clone") shown = args.as as string;
    },
    layout: () => bare(),
    layouts: () => ["main", "terminals", "win98"],
    read: async () => ({ text: "", tree: bare() }),
    settingsText: async () => '{"layouts": {"main-mic": {}, "main-herdr-voice": {}}}',
    shared: (k: string) => (k === "layout" ? shown : values[k]),
    setShared: (k: string, v: unknown) => {
      values[k] = v;
    },
    record: (c: { copy: string; base: string }) => {
      values.recorded = c;
    },
    sleep: async () => {},
  };
  assert.equal(await placeMic(herdr, { waitMs: 200 }), "main-herdr-voice-2");
  assert.deepEqual(runs[0], ["layout.clone", { name: "main", as: "main-herdr-voice-2" }]);
  assert.deepEqual(values.recorded, { copy: "main-herdr-voice-2", base: "main" });
});

// ---- running it ----

/** A herdr home in memory: files by path, the commands run and the programs exec'd. */
function fakeHome(files: Record<string, string>, shown: string, values: Record<string, unknown> = {}) {
  const home = "/home/p/.config/herdr-app";
  const fs: Record<string, string> = Object.fromEntries(Object.entries(files).map(([k, v]) => [`${home}/${k}`, v]));
  const dirs = new Set(["/home/p/.local/share/earful", "/home/p/.config/earful", "/home/p/.local/state/earful", "/home/p/.local/share/earful/bin/current/earful"]);
  const execs: string[][] = [];
  const state = { shown, values: { ...values } as Record<string, unknown> };
  const io = {
    appHome: () => home,
    layouts: () => Object.keys(fs).filter((p) => p.startsWith(`${home}/layouts/`)).map((p) => p.slice(`${home}/layouts/`.length, -5)),
    readTextFile: async (p: string) => fs[p] ?? null,
    writeTextFile: async (p: string, text: string, expected: string | null) => {
      if ((fs[p] ?? null) !== expected) throw new Error("stale");
      fs[p] = text;
    },
    exec: async (cmd: string, args: string[]) => {
      execs.push([cmd, ...args]);
      if (cmd === "rm") {
        const path = args.at(-1)!;
        delete fs[path];
        for (const d of [...dirs]) if (d === path || d.startsWith(`${path}/`)) dirs.delete(d);
      }
      if (cmd === "test") return { code: dirs.has(args[1]) ? 0 : 1, stdout: "", stderr: "" };
      return { code: 0, stdout: '{"running": false}', stderr: "" };
    },
    run: (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "layout.switch") state.shown = args.name as string;
    },
    shared: (k: string) => (k === "layout" ? state.shown : state.values[k]),
    setShared: (k: string, v: unknown) => {
      state.values[k] = v;
    },
    sleep: async () => {},
    dataHome: async () => "/home/p/.local/share",
    configHome: async () => "/home/p/.config",
    stateHome: async () => "/home/p/.local/state",
    earfulOnPath: async () => null as string | null,
  };
  return { io, fs, execs, state, dirs, home };
}

const KEYS = '{\n  "global": {\n    "ctrl-t": "tab.new",\n    "ctrl-space": "herdr-voice.toggle"\n  }\n}\n';

test("uninstall, keeping the models: copies, options, key and float go; Earful's folders stay; back on Herdr", async () => {
  const copy = JSON.stringify(withFloat("Herdr + mic"));
  const mine = JSON.stringify(withFloat("Mine"));
  const { io, fs, execs, state, dirs, home } = fakeHome(
    {
      "layouts/main.json": JSON.stringify(bare()),
      "layouts/main-herdr-voice.json": copy,
      "layouts/mine.json": mine,
      "layouts/main-mic.json": JSON.stringify(bare("Their own")),
      "settings.json": '{\n  "zoom": 1,\n  "layouts": {\n    "main-herdr-voice": { "pane_gaps": 8 },\n    "main-mic": {}\n  }\n}\n',
      "keys.json": KEYS,
    },
    "main-herdr-voice",
    { [MANIFEST_KEY]: { copies: { "main-herdr-voice": "main" }, before: "main", earful: true }, "herdr-voice.setup-done": true },
  );
  const r = await uninstall(io, { deleteData: false });
  assert.equal(state.shown, "main");
  assert.equal(fs[`${home}/layouts/main-herdr-voice.json`], undefined);
  assert.ok(fs[`${home}/layouts/main-mic.json`], "the person's main-mic stays");
  assert.equal(JSON.parse(fs[`${home}/layouts/mine.json`]).children[0].floating, undefined);
  assert.equal(fs[`${home}/settings.json`], '{\n  "zoom": 1,\n  "layouts": {\n    "main-mic": {}\n  }\n}\n');
  assert.equal(fs[`${home}/keys.json`], '{\n  "global": {\n    "ctrl-t": "tab.new"\n  }\n}\n');
  assert.ok(execs.some((e) => e[0].endsWith("/earful/bin/current/earful") && e.includes("stop")), "the service the mod installed is stopped");
  assert.ok(dirs.has("/home/p/.local/share/earful") && dirs.has("/home/p/.config/earful") && dirs.has("/home/p/.local/state/earful"));
  assert.deepEqual(r.failed, []);
  assert.ok(r.removed.includes("The toggle key, Ctrl+Space, in keys.json"));
  assert.ok(r.kept.some((k: string) => k.startsWith("Earful and its speech models")));
  assert.ok(r.kept.includes("Earful's log (/home/p/.local/state/earful)"), "the report lists the log it kept");
  for (const key of SHARED_KEYS) assert.equal(key === UNINSTALLING_KEY ? typeof state.values[key] : state.values[key], key === UNINSTALLING_KEY ? "number" : null, key);
  assert.ok(uninstalling((k: string) => state.values[k]), "the mod stays off until its folder goes");
  assert.ok(removeModFolder(io));
  assert.deepEqual(execs.at(-1), ["sh", "-c", 'sleep 1; rm -rf -- "$1"', "sh", `${home}/mods/herdr-voice`]); // timing: the command the mod runs, compared as text; nothing sleeps
  assert.match(reportSummary(r), /^Removed: /);
});

test("uninstall, deleting everything: Earful's folders go; an earful on PATH is never touched", async () => {
  const { io, execs, dirs } = fakeHome({ "layouts/main.json": JSON.stringify(bare()), "keys.json": KEYS }, "main");
  io.earfulOnPath = async () => "/home/p/.nix-profile/bin/earful";
  const r = await uninstall(io, { deleteData: true });
  assert.ok(!dirs.has("/home/p/.local/share/earful") && !dirs.has("/home/p/.config/earful"));
  // Its log goes too, after the service stopped (add-service-log design 4).
  assert.ok(!dirs.has("/home/p/.local/state/earful"));
  assert.ok(r.removed.includes("Earful's log (/home/p/.local/state/earful)"));
  const stop = execs.findIndex((e) => e.includes("stop"));
  const rmLog = execs.findIndex((e) => e[0] === "rm" && e.includes("/home/p/.local/state/earful"));
  assert.ok(stop >= 0 && rmLog > stop, "the log goes after the service stopped");
  assert.ok(!execs.some((e) => e[0] === "rm" && e.some((a) => a.includes(".nix-profile"))));
  assert.ok(r.kept.some((k: string) => k.includes("/home/p/.nix-profile/bin/earful")));
  assert.ok(r.removed.includes("Earful and its speech models (/home/p/.local/share/earful)"));
});

test("a file changed meanwhile is not overwritten: the copy stays and the report says what to do", async () => {
  const { io, fs, home } = fakeHome({ "layouts/main-herdr-voice.json": JSON.stringify(withFloat("Herdr + mic")), "keys.json": KEYS }, "main");
  const read = io.readTextFile;
  let reads = 0;
  io.readTextFile = async (p: string) => {
    const t = await read(p);
    if (p.endsWith("main-herdr-voice.json") && ++reads === 2) return `${t} `;
    return t;
  };
  const r = await uninstall(io, {});
  assert.ok(fs[`${home}/layouts/main-herdr-voice.json`]);
  assert.match(r.failed[0], /changed meanwhile/);
  assert.match(reportSummary(r), /by hand/);
});

test("the mod's folder is only ever its own", () => {
  assert.equal(modFolder("/home/p/.config/herdr-app"), "/home/p/.config/herdr-app/mods/herdr-voice");
  assert.equal(modFolder(""), null);
  assert.equal(modFolder("/x/.."), null);
});

test("“uninstalling” is a lease: it ends by itself when herdr quit mid-run, so a reinstall works (review of #159)", () => {
  const now = 1_000_000;
  const get = (v: unknown) => (k: string) => (k === UNINSTALLING_KEY ? v : null);
  assert.equal(uninstalling(get(now - 1_000), now), true);
  assert.equal(uninstalling(get(now - UNINSTALL_LEASE_MS - 1), now), false, "a lease nobody renewed");
  assert.equal(uninstalling(get(true), now), false, "a value from before the lease never sticks");
  assert.equal(uninstalling(get(null), now), false);
  assert.equal(uninstalling(get(now + 60 * UNINSTALL_LEASE_MS), now), false, "a clock set back gives no lease for good");
});

test("the dialog's note says what yes does to an earful of the person's own (review of #159)", () => {
  assert.match(keepNote(null), /reinstall quick/);
  const nix = keepNote("/home/p/.nix-profile/bin/earful");
  assert.match(nix, /speech models/);
  assert.match(nix, /settings/);
  assert.match(nix, /stops its service/);
  assert.match(nix, /\/home\/p\/\.nix-profile\/bin\/earful/);
  assert.match(nix, /stays/);
});
