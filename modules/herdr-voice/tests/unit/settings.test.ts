// The popup's settings as plain data (mod/lib/settings.js; herdr-app-ui spec "Result and settings popup").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { BACKEND_CHOICES, COMMON_LANGUAGES, GPU_FALLBACK, NO_GPU_SUPPORT, afterGpuFallback, backendToSave, fellBack, gpuSupport, LANGUAGES, afterAnswer, backendApplied, backendName, buttonLabel, clearChoices, clearName, closeQuestion, languageChoices, languageName, limitError, modelChoices, modelLabel, questionLines, saveErrorText, unsavedChanges } from "../../mod/lib/settings.js";

const config = { device: "system", model: "base", language: "auto", vocabulary: ["Herdr"], rules: [{ from: "hurdle", to: "herdr" }], limit_s: 300 };
const fields = { model: "base", language: "auto", vocabulary: "Herdr", rules: "hurdle = herdr", limit: "300" };

test("nothing is unsaved while the fields match the settings Earful returned", () => {
  assert.equal(unsavedChanges(config, fields), false);
  // Blank lines and spaces around terms are not changes.
  assert.equal(unsavedChanges(config, { ...fields, vocabulary: " Herdr \n\n", rules: "hurdle=herdr\n" }), false);
});

test("each setting that waits for Save counts as unsaved", () => {
  assert.equal(unsavedChanges(config, { ...fields, language: "de" }), true);
  assert.equal(unsavedChanges(config, { ...fields, model: "small" }), true);
  assert.equal(unsavedChanges(config, { ...fields, vocabulary: "Herdr\nEarful" }), true);
  assert.equal(unsavedChanges(config, { ...fields, rules: "" }), true);
  assert.equal(unsavedChanges(config, { ...fields, limit: "120" }), true);
});

test("the microphone and the toggle key never count: they are saved at once", () => {
  assert.equal(unsavedChanges({ ...config, device: "USB Headset" }, fields), false);
});

test("Run on: Automatic, CPU or GPU, saved with Save", () => {
  assert.deepEqual(BACKEND_CHOICES.map((c) => c.label), ["Automatic", "CPU", "GPU"]);
  assert.equal(backendName("auto"), "Automatic");
  assert.equal(backendName("cpu"), "CPU");
  // A value from a later Earful shows as it is.
  assert.equal(backendName("npu"), "npu");
  const withBackend = { ...config, backend: "auto" };
  assert.equal(unsavedChanges(withBackend, { ...fields, backend: "auto" }), false);
  assert.equal(unsavedChanges(withBackend, { ...fields, backend: "cpu" }), true);
  // An Earful without the setting: the popup holds none, and nothing waits.
  assert.equal(unsavedChanges(config, { ...fields, backend: undefined }), false);
});

test("Run on offers a choice only to an Earful with GPU support", () => {
  // Review of #132: Nix and development builds run on the CPU whatever the setting says.
  assert.equal(gpuSupport(["cpu", "vulkan"]), true);
  assert.equal(gpuSupport(["cpu"]), false);
  assert.equal(gpuSupport(undefined), false);
  assert.equal(NO_GPU_SUPPORT, "CPU (this Earful has no GPU support)");
});

test("the line under Run on says what Earful runs on now, or that a change waits for a restart", () => {
  assert.equal(backendApplied({ choice: "auto", running: "cpu" }), "Now on the CPU");
  assert.equal(backendApplied({ choice: "gpu", running: "vulkan" }), "Now on the GPU; on some laptops the CPU is faster");
  // GPU asked for and none answered: the line shows the fallback.
  assert.equal(backendApplied({ choice: "gpu", running: "cpu" }), "Now on the CPU");
  assert.equal(backendApplied({ choice: "cpu", running: "vulkan", restarting: true }), "Restarting Earful…");
  assert.equal(backendApplied({ choice: "cpu", running: "vulkan", pending: true }), "Applies when Earful restarts");
  assert.equal(backendApplied({ choice: "auto", running: null }), null);
});

test("a CPU-only model says under Run on that it runs on the CPU, even where Earful has the GPU", () => {
  assert.equal(backendApplied({ choice: "auto", running: "vulkan", cpuOnly: "large-v3-turbo" }), "Now on the CPU (large-v3-turbo runs on the CPU)");
  assert.equal(backendApplied({ choice: "gpu", running: "cpu", cpuOnly: "large-v3-turbo" }), "Now on the CPU (large-v3-turbo runs on the CPU)");
  assert.equal(backendApplied({ choice: "cpu", running: "vulkan", restarting: true, cpuOnly: "large-v3-turbo" }), "Restarting Earful…");
  assert.equal(backendApplied({ choice: "auto", running: null, cpuOnly: "large-v3-turbo" }), null);
});

test("without settings loaded, nothing is unsaved", () => {
  assert.equal(unsavedChanges(null, fields), false);
});

test("languages: Auto-detect, the common ones, then the rest by name", () => {
  const choices = languageChoices();
  assert.deepEqual(choices[0], { value: "auto", label: "Auto-detect" });
  assert.deepEqual(choices.slice(1, 1 + COMMON_LANGUAGES.length).map((c: { value: string }) => c.value), COMMON_LANGUAGES);
  const rest = choices.slice(1 + COMMON_LANGUAGES.length).map((c: { label: string }) => c.label);
  assert.deepEqual(rest, [...rest].sort((a, b) => a.localeCompare(b)));
  assert.equal(choices.length, 1 + Object.keys(LANGUAGES).length, "every language once");
  assert.equal(languageName("de"), "German");
  assert.equal(languageName("auto"), "Auto-detect");
  assert.equal(languageName("xx"), "xx", "an unknown code shows as it is");
});

test("Whisper's languages with a two-letter code, as Earful accepts them", () => {
  assert.equal(Object.keys(LANGUAGES).length, 98);
  assert.equal(LANGUAGES.jw, "Javanese", "whisper.cpp's code for Javanese");
});

test("models: every size but the voice activity model, with its download size and whether it is installed", () => {
  const models = [
    { id: "tiny", size_bytes: 77_700_000, english_only: false, installed: true, selected: false, companion: false },
    { id: "base", size_bytes: 147_900_000, english_only: false, installed: true, selected: true, companion: false },
    { id: "small.en", size_bytes: 487_600_000, english_only: true, installed: false, selected: false, companion: false },
    { id: "large-v3-turbo", size_bytes: 1_624_555_275, english_only: false, installed: false, selected: false, companion: false, cpu_only: true },
    { id: "silero", size_bytes: 885_000, english_only: false, installed: true, selected: false, companion: true },
  ];
  assert.deepEqual(modelChoices(models).map((m: { value: string; label: string }) => [m.value, m.label]), [
    ["tiny", "tiny · 78 MB · installed"],
    ["base", "base · 148 MB · installed"],
    ["small.en", "small.en (English) · 488 MB"],
    ["large-v3-turbo", "large-v3-turbo · 1.6 GB · Most accurate. Slow on most laptops. Runs on the CPU."],
  ]);
  assert.equal(modelChoices(models).find((m: { value: string }) => m.value === "large-v3-turbo").short, "large-v3-turbo · 1.6 GB", "the closed list leaves the hint out");
});

test("setup's model list shows the same size and hint, with its own note", () => {
  const turbo = { id: "large-v3-turbo", size_bytes: 1_624_555_275, english_only: false, cpu_only: true };
  assert.equal(modelLabel(turbo), "large-v3-turbo · 1.6 GB · Most accurate. Slow on most laptops. Runs on the CPU.");
  assert.equal(modelLabel({ id: "base", size_bytes: 147_951_465, english_only: false }, " · suggested"), "base · 148 MB · suggested");
  assert.equal(modelLabel({ id: "medium.en", size_bytes: 1_533_774_781, english_only: true }), "medium.en (English) · 1.5 GB");
});

test("buttons say on themselves that they worked", () => {
  assert.equal(buttonLabel("copy", "Copy", null), "Copy");
  assert.equal(buttonLabel("copy", "Copy", "copy"), "Copied ✓");
  assert.equal(buttonLabel("copy-raw", "Copy without replacements", "copy-raw"), "Copied ✓");
  assert.equal(buttonLabel("copy", "Copy", "copy-raw"), "Copy", "only the button clicked");
  assert.equal(buttonLabel("insert", "Insert again", "insert"), "Inserted ✓");
  assert.equal(buttonLabel("save", "Save", "save"), "Saved ✓");
});

test("a copy says when Earful clears it again, and nothing when it stays", () => {
  assert.equal(buttonLabel("copy", "Copy", "copy", 300), "Copied ✓ · clears in 5 min");
  assert.equal(buttonLabel("copy-raw", "Copy without replacements", "copy-raw", 3600), "Copied ✓ · clears in 1 h");
  assert.equal(buttonLabel("copy", "Copy", "copy", 0), "Copied ✓");
  assert.equal(buttonLabel("save", "Save", "save", 300), "Saved ✓", "only copies");
  assert.equal(clearName(90), "90 s");
});

test("the clear delay: Keep for 0, the usual delays, and one set elsewhere in its place", () => {
  assert.deepEqual(
    clearChoices(300).map((c: { label: string }) => c.label),
    ["Keep", "After 1 min", "After 5 min", "After 15 min", "After 1 h"],
  );
  assert.deepEqual(
    clearChoices(90).map((c: { value: number }) => c.value),
    [0, 60, 90, 300, 900, 3600],
  );
  const withClear = { ...config, clipboard_clear_s: 300 };
  assert.equal(unsavedChanges(withClear, { ...fields, clear: 300 }), false);
  assert.equal(unsavedChanges(withClear, { ...fields, clear: 0 }), true);
  assert.equal(unsavedChanges(config, { ...fields, clear: undefined }), false, "an older Earful has no such setting");
});

test("a recording limit that is not a number of seconds is an error, not a silent no-op", () => {
  assert.equal(limitError("120"), null);
  assert.equal(limitError(" 90 "), null);
  assert.equal(limitError(""), null, "blank keeps the current limit");
  assert.equal(limitError("0"), "The recording limit needs a number of seconds above 0");
  assert.equal(limitError("abc"), "The recording limit needs a number of seconds above 0");
});

test("closing asks about unsaved settings, else about a download still under way, else nothing", () => {
  assert.equal(closeQuestion({ unsaved: true, download: null }), "save");
  assert.equal(closeQuestion({ unsaved: true, download: { id: "small" } }), "save");
  assert.equal(closeQuestion({ unsaved: false, download: { id: "small" } }), "download");
  assert.equal(closeQuestion({ unsaved: false, download: null }), null);
});

test("“Save changes?” says that a download under way stops too (review of #46, new 3)", () => {
  assert.deepEqual(questionLines("save", { download: null }), ["Save changes?"]);
  assert.deepEqual(questionLines("save", { download: { id: "small" } }), ["Save changes?", "Downloading small stops too"]);
  assert.deepEqual(questionLines("download", { download: { id: "small" } }), ["Stop downloading small?"]);
  assert.deepEqual(questionLines(null, { download: { id: "small" } }), []);
});

test("an answer goes on to what asked: closing, or setup for “Run setup again” (review of #46, new 1)", () => {
  assert.deepEqual(afterAnswer("save", { then: "close" }), { save: true, go: "close" });
  assert.deepEqual(afterAnswer("discard", { then: "close" }), { save: false, go: "close" });
  assert.deepEqual(afterAnswer("save", { then: "setup" }), { save: true, go: "setup" });
  assert.deepEqual(afterAnswer("discard", { then: "setup" }), { save: false, go: "setup" });
  assert.deepEqual(afterAnswer("stop", { then: "setup" }), { save: false, go: "setup" });
  assert.deepEqual(afterAnswer("keep", { then: "setup" }), { save: false, go: null }, "only Keep editing stays");
});

/** An error as rpc.js's EarfulError gives it: `code`, `message`, `data` and `is(name)`. */
function earfulError(code: number, message: string, data?: { code: string; detail?: string }) {
  return Object.assign(new Error(message), { code, data, is: (name: string) => data?.code === name });
}

test("a setting Earful refused is named in plain words, never by its protocol name", () => {
  // The popup's text as typed: blank lines are dropped before saving, so Earful's index is not the line.
  const typed = { vocabulary: "Herdr\n\nEarful\n\nwhisper", rules: "\nhurdle = herdr\n\nerful = Earful" };
  const invalid = (detail: string) => saveErrorText(earfulError(1011, "A setting is not valid", { code: "invalid_config", detail }), typed);
  assert.equal(invalid("limit_s: is 99999; it must be between 1 and 1800 seconds"), "The recording limit is 99999; it must be between 1 and 1800 seconds");
  assert.equal(invalid("vocabulary: has 600 terms; at most 500 are allowed"), "The vocabulary has 600 terms; at most 500 are allowed");
  // Entries are named by the line the person sees, as "Rule on line N needs …" does (review of #60).
  assert.equal(invalid("vocabulary[2]: is 300 characters long; at most 100 are allowed"), "Vocabulary on line 5: the term is 300 characters long; at most 100 are allowed");
  assert.equal(invalid("rules[1].to: must not contain control characters"), "Rule on line 4: the right side must not contain control characters");
  assert.equal(invalid("rules[0].from: must not be empty"), "Rule on line 2: the left side must not be empty");
  // The model and the language come from lists, so Earful's text (which names its CLI) is not shown.
  assert.equal(invalid("model: `huge` is not a known model; choose one of tiny, base (`earful models list`)"), "Earful doesn't know that model; pick another from the list");
  assert.equal(invalid("language: `xx` is not a language Whisper knows; use `auto` or an ISO 639-1 code such as `en` or `de`"), "Earful doesn't know that language; pick another from the list");
  // A setting the mod does not know, or a detail in another form. Earful refuses the same way every time, so no
  // "try again" (review of #60).
  assert.equal(invalid("idle_exit_s: is 0; it must be between 10 and 86400 seconds"), "Earful refused a setting");
  assert.equal(invalid("no colon here"), "Earful refused a setting");
});

test("Save never shows the protocol's, serde's or herdr's own text", () => {
  const generic = "Couldn't save the settings; try again";
  // A standard JSON-RPC error with serde's text (Earful's `decode`).
  assert.equal(saveErrorText(earfulError(-32602, "Invalid params: duplicate field `model` at line 1 column 80")), generic);
  assert.equal(saveErrorText(earfulError(-32603, "The config could not be written: Permission denied (os error 13)")), generic);
  // herdr's own error for a stale cx, which rc.2 showed after Save.
  assert.equal(saveErrorText(new Error("cx is no longer valid: it was captured during an earlier call and used later. Use cx.spawn or take cx from the callback arguments instead.")), generic);
  assert.equal(saveErrorText("odd"), generic);
  // A dictation started in between.
  assert.equal(saveErrorText(earfulError(1004, "Busy", { code: "busy", detail: "settings cannot change while a dictation is active; try again once it ends" })), "Settings apply once the dictation ends");
});

// isolate-speech-engine design 9, task 4.8: after a GPU crash Earful saved `backend = "cpu"`; a popup opened before
// it must not write the old choice back.
test("Save sends Run on only when the person changed it in the popup", () => {
  assert.equal(backendToSave({ choosable: true, choice: "auto", config: { backend: "auto" } }), undefined, "unchanged: left to Earful");
  assert.equal(backendToSave({ choosable: true, choice: "gpu", config: { backend: "auto" } }), "gpu");
  assert.equal(backendToSave({ choosable: true, choice: "cpu", config: { backend: "gpu" } }), "cpu");
  assert.equal(backendToSave({ choosable: false, choice: "gpu", config: { backend: "auto" } }), undefined, "no GPU support: never");
  assert.equal(backendToSave({ choosable: true, choice: "gpu", config: null }), undefined);
});

test("an outcome with gpu_fallback is noticed once", () => {
  const outcome = { id: "d-2", code: "returned", notes: [{ code: "gpu_fallback" }], at: "" };
  assert.equal(fellBack(outcome, null), true);
  assert.equal(fellBack(outcome, "d-2"), false, "already handled");
  assert.equal(fellBack({ ...outcome, notes: [] }, null), false);
  assert.equal(fellBack(null, null), false);
});

test("after the GPU fallback the popup takes Earful's settings, keeping a Run on the person picked", () => {
  const fresh = { backend: "cpu", model: "base" };
  // The popup still showed the old choice: it now shows CPU, and Save has nothing of Run on to send.
  assert.deepEqual(afterGpuFallback({ config: { backend: "auto" }, choice: "auto", fresh }), { config: fresh, choice: "cpu" });
  assert.equal(backendToSave({ choosable: true, choice: "cpu", config: fresh }), undefined);
  // The person had picked GPU in the popup, unsaved: that stays theirs to save.
  assert.deepEqual(afterGpuFallback({ config: { backend: "auto" }, choice: "gpu", fresh }), { config: fresh, choice: "gpu" });
  assert.match(GPU_FALLBACK, /GPU engine crashed/);
  assert.match(GPU_FALLBACK, /Run on/);
});
